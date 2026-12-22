"""Run using the same Python as ComfyUI. Pass a ComfyUI directory to compare native UMT5 layers."""
from io import StringIO
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'resources'))
ENGINE = Path(sys.argv.pop(1)).resolve() if len(sys.argv) > 1 else None

import av
import numpy as np
from PIL import Image
import torch
import hearclear_director as director
from hearclear_pose import bridge_joints, draw, frames, photo, select_actor, write_mp4


class WorkerTest(unittest.TestCase):
    def test_progress_and_memory_never_share_a_line(self):
        class SlowPipe(StringIO):
            def write(self, text):
                middle = len(text) // 2
                super().write(text[:middle])
                time.sleep(0)
                return middle + super().write(text[middle:])

        def send(key):
            for i in range(50):
                director.report(key, i)

        pipe = SlowPipe()
        with patch.object(director, 'CHANNEL', pipe):
            sampler = threading.Thread(target=send, args=('memory',))
            sampler.start()
            send('sample')
            sampler.join()
            director.report('done')
        rows = [json.loads(line) for line in pipe.getvalue().splitlines()]
        self.assertEqual(len(rows), 101)
        self.assertEqual(rows[-1], ['done', 0])
        for event in ('sample', 'memory'):
            self.assertEqual([value for key, value in rows if key == event], list(range(50)))


class MotionTest(unittest.TestCase):
    def test_identity_survives_detector_reordering(self):
        initial = np.array([[0.1, 0.1, 0.4, 0.9], [0.6, 0.1, 0.85, 0.8]])
        scores = np.array([0.91, 0.96])
        self.assertEqual(select_actor(initial, scores, None, None), 0)
        self.assertEqual(select_actor(initial, scores, None, 0.8), 1)
        self.assertEqual(select_actor(initial[::-1], scores, initial[0], 0.8), 1)
        self.assertIsNone(select_actor(initial[1:], scores[:1], initial[0], None))

    def test_only_short_internal_occlusions_are_interpolated(self):
        samples = np.zeros((9, 18, 2))
        samples[1:3, 2] = np.nan
        samples[3, 2] = [9, 12]
        samples[2:7, 4] = np.nan
        samples[-1, 6] = np.nan
        repaired = bridge_joints(samples)
        self.assertEqual(repaired[1, 2].tolist(), [3, 4])
        self.assertTrue(np.isnan(repaired[4, 4]).all())
        self.assertTrue(np.isnan(repaired[-1, 6]).all())
        self.assertEqual(draw(repaired[4], (1920, 1080), (144, 256)).size, (144, 256))

    def test_pts_seek_exact_eof_and_reject_truncated_clip(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'motion.mp4'
            write_mp4(path, (Image.new('RGB', (96, 64), (i*4,)*3) for i in range(48)), (96, 64))
            with av.open(str(path)) as video:
                self.assertEqual(video.streams.video[0].frames, 48)
            selected = list(frames(path, 0.5, 33))
            self.assertEqual(len(selected), 33)
            self.assertLess(abs(selected[0].getpixel((0, 0))[0] - 32), 4)
            self.assertLess(abs(selected[-1].getpixel((0, 0))[0] - 160), 4)
            self.assertEqual(len(list(frames(path, 1, 33))), 32)
            with self.assertRaisesRegex(ValueError, 'short_video'):
                list(frames(path, 2.5, 33))

    def test_portrait_reference_is_not_center_cropped(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'role.png'
            Image.new('RGB', (120, 240), 'red').save(path)
            reference = photo(path, (320, 192))
            self.assertEqual(tuple(reference.shape), (1, 192, 320, 3))
            self.assertLess(reference[0, 0, 160, 1].item(), 0.1)
            self.assertGreater(reference[0, 0, 0, 1].item(), 0.7)


@unittest.skipUnless(ENGINE, 'Specify the ComfyUI path to test real weights')
class EncoderTest(unittest.TestCase):
    @torch.inference_mode()
    def test_streamed_blocks_match_native_pytorch_attention(self):
        from safetensors import safe_open
        from sentencepiece import SentencePieceProcessor
        from hearclear_umt5 import block, relative_buckets
        sys.path.insert(0, str(ENGINE))
        sys.argv = ['main.py', '--cpu', '--disable-dynamic-vram']
        import comfy.options
        comfy.options.enable_args_parsing()
        import nodes
        import comfy.ops
        from comfy.ldm.modules.attention import attention_pytorch
        from comfy.text_encoders.t5 import T5Block
        self.assertTrue(nodes.NODE_CLASS_MAPPINGS)
        path = ENGINE / 'models' / 'text_encoders' / 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'
        with safe_open(path, framework='pt') as weights:
            tokenizer = SentencePieceProcessor(model_proto=weights.get_tensor('spiece_model').numpy().tobytes())
            a, b = tokenizer.encode(['一个人跳着舞。A dancer in red.', 'one shot'], add_eos=True)
            lengths = torch.tensor([len(a), len(b)])
            size = len(a)
            tokens = torch.tensor(a + b + [0] * (size - len(b)))
            x = weights.get_tensor('shared.weight').index_select(0, tokens).view(2, size, 4096).float()
            mask = (torch.arange(size)[None, :] >= lengths[:, None])[:, None, None, :]
            bias = torch.zeros_like(mask, dtype=torch.float32).masked_fill(mask, -torch.finfo(x.dtype).max)
            for i in (0, 9, 23):
                streamed = block(x, weights, i, relative_buckets(size), lengths)
                native = T5Block(4096, 4096, 10240, 'gelu_pytorch_tanh', True, 64, True, torch.float32,
                                 'meta', comfy.ops.disable_weight_init)
                state = {}
                for key in native.state_dict():
                    name = f'encoder.block.{i}.' + key
                    tensor = weights.get_tensor(name).float()
                    scale = name.replace('.weight', '.scale_weight')
                    if scale in weights.keys():
                        tensor.mul_(weights.get_tensor(scale))
                    state[key] = tensor
                native.load_state_dict(state, assign=True)
                expected, _ = native(x.clone(), mask=bias, optimized_attention=attention_pytorch)
                torch.testing.assert_close(streamed, expected, rtol=1e-4, atol=1e-4)
                del state, native


if __name__ == '__main__':
    torch.set_num_threads(3)
    unittest.main()
