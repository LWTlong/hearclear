"""Run one bounded creation stage. Only the parent selects paths, models and shot sizes."""
import gc
import json
import os
from pathlib import Path
import sys
import threading
import traceback

CHANNEL = sys.stdout
OUTPUT_LOCK = threading.Lock()
MIB = 1024 ** 2
NEGATIVE = 'blurry, static, subtitles, text, watermark, distorted anatomy, low quality'


def report(event, value=0):
    # The memory sampler and inference callbacks share the same line-oriented pipe.
    with OUTPUT_LOCK:
        CHANNEL.write(json.dumps([event, value]) + '\n')
        CHANNEL.flush()


def monitor(stop):
    import psutil
    process = psutil.Process()
    low = 0
    if sys.platform == 'win32':
        import ctypes
        class MemoryStatus(ctypes.Structure):
            _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong)] + [
                (name, ctypes.c_ulonglong) for name in ('ram', 'free', 'limit', 'commit', 'total', 'avail', 'extra')]
        status = MemoryStatus()
        status.length = ctypes.sizeof(status)
    while not stop.is_set():
        info = process.memory_info()
        ram = psutil.virtual_memory().available // MIB
        commit = None
        if sys.platform == 'win32' and ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            commit = status.commit // MIB
        report('memory', [info.rss // MIB, getattr(info, 'peak_wset', info.rss) // MIB, ram, commit])
        commit_low = commit is not None and commit < 768
        low = low + 1 if commit_low or ram < 256 else 0
        if low >= 3:
            report('commit' if commit_low else 'ram')
            os._exit(3)
        stop.wait(0.4)


def pose(request, root, directory):
    import numpy as np
    from hearclear_pose import extract, draw, write_mp4, FPS
    size = tuple(request['size'])
    count = request['seconds'] * FPS + 1
    points, original, hits = extract(request['source'], root / 'pose' / request['models']['pose'],
                                    request['start'], count, request.get('anchor'), lambda i: report('pose', i))
    np.savez(directory / 'pose.npz', points=points, size=original)
    write_mp4(directory / 'pose.mp4', (draw(p, original, size) for p in points[:-1]), size)
    report('hits', hits)


def mapped_vace(path):
    """Bind the fixed Wan 2.1 VACE weights to an empty module without a second host copy."""
    import torch
    from safetensors import safe_open
    from comfy import model_detection, model_management, model_patcher
    device = model_management.get_torch_device()
    prefix = 'model.diffusion_model.'
    with safe_open(path, framework='pt', device='cpu') as tensors:
        weights = {key.removeprefix(prefix): tensors.get_tensor(key) for key in tensors.keys()}
    config = model_detection.model_config_from_unet(weights, '')
    if not config or config.unet_config.get('model_type') != 'vace':
        raise ValueError('vace_model')
    cast = model_management.unet_manual_cast(torch.float16, device, config.supported_inference_dtypes)
    config.set_inference_dtype(torch.float16, cast, device=device)
    model = config.get_model(weights, '', device=torch.device('meta'))
    model.diffusion_model.load_state_dict(config.process_unet_state_dict(weights), strict=True, assign=True)
    if any(t.is_meta for t in (*model.parameters(), *model.buffers())):
        raise ValueError('vace_model')
    model.device = torch.device('cpu')
    return model_patcher.ModelPatcher(model, load_device=device, offload_device=model.device)


def render(request, engine, directory):
    import torch
    cpu = request.get('cpu', False)
    if not cpu and not torch.cuda.is_available():
        raise ValueError('cuda')
    sys.path.insert(0, str(engine))
    sys.argv = [str(engine / 'main.py'), '--offline', '--disable-all-custom-nodes', '--disable-dynamic-vram',
                '--disable-pinned-memory', '--disable-async-offload', '--cpu-vae', '--fp16-unet', '--preview-method', 'none']
    sys.argv += ['--cpu'] if cpu else ['--novram', '--reserve-vram', '1.25']
    import comfy.options
    comfy.options.enable_args_parsing()
    from comfy import model_management, utils
    import nodes
    import numpy as np
    from PIL import Image
    from safetensors import safe_open
    from comfy_extras.nodes_model_advanced import ModelSamplingSD3
    from comfy_extras.nodes_wan import TrimVideoLatent, WanVaceToVideo
    from hearclear_pose import photo, draw, write_mp4

    def release():
        model_management.unload_all_models()
        gc.collect()
        model_management.soft_empty_cache(force=True)

    def condition(index):
        with safe_open(directory / 'embeddings.safetensors', framework='pt', device='cpu') as values:
            value = values.get_tensor(str(index))
            return [[torch.nn.functional.pad(value, (0, 0, 0, 512 - value.shape[1])), {}]]

    if not cpu:
        torch.cuda.reset_peak_memory_stats()
    index, length = request['index'], request['frames']
    size = tuple(request['size'])
    width, height = size
    models = request['models']
    motion = request['mode'] == 'motion'
    report('reference')
    control, mask, reference = None, None, None
    if request.get('photo'):
        reference = photo(request['photo'], size)
    if motion:
        offset = index * (length - 1)
        with np.load(directory / 'pose.npz', allow_pickle=False) as track:
            points = track['points'][offset:offset + length]
            original = track['size']
            if len(points) != length:
                raise ValueError('short_video')
            control = torch.from_numpy(np.stack([np.asarray(draw(p, original, size)) for p in points])).float() / 255
        if index:
            # Keep the previous window's boundary image as known pixels, then resume pose conditioning.
            with Image.open(directory / 'boundary.png') as prior:
                control[0] = torch.from_numpy(np.array(prior)).float() / 255
            mask = torch.ones((length, height, width))
            mask[0] = 0
    positive, negative = condition(1 if motion else request['embedding']), condition(0)
    vae, = nodes.VAELoader().load_vae(models['vae'])
    positive, negative, latent, trim = WanVaceToVideo.execute(
        positive, negative, vae, width, height, length, 1, 1.0, control_video=control,
        control_masks=mask, reference_image=reference).result
    del vae, control, mask, reference
    release()

    report('sample')
    model = mapped_vace(engine / 'models' / 'diffusion_models' / models['vace'])
    model, = ModelSamplingSD3().patch(model, 8.0)
    utils.set_progress_bar_global_hook(lambda value, total, preview, **_: report('sample', value))
    try:
        sampled, = nodes.KSampler().sample(model, request['seed'] + index, request['steps'], 5.0,
                                            'uni_pc', 'simple', positive, negative, latent)
    finally:
        utils.set_progress_bar_global_hook(None)
    del model, positive, negative, latent
    release()

    report('decode')
    vae, = nodes.VAELoader().load_vae(models['vae'])
    latent, = TrimVideoLatent.execute(sampled, trim).result
    images, = nodes.VAEDecodeTiled().decode(vae, latent, 192, 48, 16, 4)
    del sampled, vae, latent
    release()
    if tuple(images.shape) != (length, height, width, 3) or not torch.isfinite(images).all().item():
        raise ValueError('decode')
    report('encode')

    def image(frame):
        return Image.fromarray(frame.mul(255).round().clamp_(0, 255).byte().cpu().numpy())

    # Keep exactly one boundary sample out of the output. Adjacent windows share the same media time.
    if motion:
        image(images[-1]).save(directory / 'boundary.png')
    write_mp4(directory / f'shot-{index}.mp4', (image(frame) for frame in images[:request['keep']]), size)


def run():
    sys.stdout = sys.stderr
    engine, directory = map(lambda p: Path(p).resolve(), sys.argv[1:])
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    request = json.loads(sys.stdin.buffer.readline(65536))
    stop = threading.Event()
    sampler = threading.Thread(target=monitor, args=(stop,), daemon=True)
    sampler.start()
    try:
        execute(request, engine, directory)
    finally:
        stop.set()
        sampler.join()
    report('done')


def execute(request, engine, directory):
    import torch
    torch.set_num_threads(min(6, os.cpu_count() or 1))
    root = engine / 'models'
    with torch.inference_mode():
        if request['stage'] == 'pose':
            pose(request, root, directory)
        elif request['stage'] == 'text':
            from hearclear_umt5 import encode
            encode(root / 'text_encoders' / request['models']['text'], [NEGATIVE, *request['prompts']],
                   directory / 'embeddings.safetensors', lambda value: report('text', value))
        elif request['stage'] == 'render':
            try:
                render(request, engine, directory)
            finally:
                if torch.cuda.is_initialized():
                    report('vram', torch.cuda.max_memory_reserved() // MIB)
        else:
            raise ValueError('stage')


if __name__ == '__main__':
    try:
        run()
    except Exception as error:
        traceback.print_exc()
        reason = str(error)
        if reason in ('short_video', 'lost_actor', 'resolution', 'long_prompt', 'pose_model', 'vace_model', 'cuda', 'decode'):
            report(reason)
        elif 'cuda out of memory' in reason.lower() or 'cuda error: out of memory' in reason.lower():
            report('vram_limit')
        elif any(t in reason.lower() for t in ('no kernel image', 'cuda driver', 'cuda initialization')):
            report('cuda')
        elif getattr(error, 'winerror', None) == 1455 or 'paging file' in reason.lower():
            report('commit')
        elif isinstance(error, MemoryError) or 'out of memory' in reason.lower() or 'allocate memory' in reason.lower():
            report('ram')
        elif isinstance(error, ImportError):
            report('environment')
        else:
            report('error')
        sys.exit(1)
