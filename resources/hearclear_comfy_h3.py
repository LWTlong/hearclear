"""MiniMax H3 stages for the embedded ComfyUI canvas."""
from collections import deque
from contextlib import contextmanager
import gc
import math
from pathlib import Path


def register(profile, set_stage):
    import folder_paths
    import node_helpers
    import nodes
    import torch
    from comfy import model_management, sd

    if not {'MiniMaxH3ReferenceToVideo', 'MiniMaxH3ContextWindows'} <= nodes.NODE_CLASS_MAPPINGS.keys():
        return False

    from comfy.utils import common_upscale
    from comfy_api.latest._input_impl.video_types import VideoFromFile
    from comfy_extras.nodes_context_windows import MiniMaxH3ContextWindowsNode
    from comfy_extras.nodes_custom_sampler import BasicGuider, BasicScheduler, KSamplerSelect, RandomNoise, SamplerCustomAdvanced
    from comfy_extras.nodes_minimax_h3 import MiniMaxH3ReferenceToVideo

    compact = profile == 'compact'

    def model_names(folder, prefix):
        return ([name for name in folder_paths.get_filename_list(folder) if Path(name).name.startswith(prefix)],)

    def run_stage(label, function, *args):
        set_stage(label)
        try:
            return function(*args)
        finally:
            try:
                model_management.unload_all_models()
                gc.collect()
                model_management.soft_empty_cache(force=True)
            finally:
                set_stage(None)

    @contextmanager
    def sampling_policy():
        if not compact:
            yield
            return
        # KEEP: ComfyUI's sampler reads the process-wide offload policy. The studio runs one prompt at a time,
        # and the synchronous policy applies only while this stage owns the diffusion model.
        saved = (model_management.vram_state, model_management.NUM_STREAMS,
                 model_management.DISABLE_PINNED_MEMORY, model_management.MAX_PINNED_MEMORY)
        model_management.vram_state = model_management.VRAMState.NO_VRAM
        model_management.NUM_STREAMS = 0
        model_management.DISABLE_PINNED_MEMORY = True
        model_management.MAX_PINNED_MEMORY = 0
        try:
            yield
        finally:
            (model_management.vram_state, model_management.NUM_STREAMS,
             model_management.DISABLE_PINNED_MEMORY, model_management.MAX_PINNED_MEMORY) = saved

    class ReferenceInputs:
        # KEEP: Reuse H3's native reference sizing, timing and latent preparation. Load Qwen only after the VAE is released.
        def tokenize(self, _prompt, *, minimax_ref_items):
            self.items = minimax_ref_items

        def encode_from_tokens_scheduled(self, _tokens):
            return [[None, {}]]

    def reference_stage(video, photo, vae_name, prompt, width, height, length):
        capture = ReferenceInputs()
        vae, = nodes.VAELoader().load_vae(vae_name)
        if compact and length > 22:
            # KEEP: 128px tiles with 32px overlap keep reference encoding within the compact memory budget.
            vae.first_stage_model.tile_size = 128
            vae.first_stage_model.tile_overlap_min = 32
        conditioning, latent = MiniMaxH3ReferenceToVideo.execute(
            capture, prompt, width, height, length, vae=vae, ref_images={'ref_image_0': photo},
            ref_videos={'ref_video_0': video}).result
        return capture.items, conditioning[0][1]['minimax_refs'], latent

    def text_stage(clip_name, prompt, references, blocks):
        clip, = nodes.CLIPLoader().load_clip(clip_name, 'minimax', device='cpu' if compact else 'default')
        tokens = clip.tokenize(prompt, minimax_ref_items=references)
        return node_helpers.conditioning_set_values(clip.encode_from_tokens_scheduled(tokens), {'minimax_refs': blocks})

    def sample_stage(unet_name, conditioning, latent, steps, seed, lora_name, window_frames, overlap_frames):
        path = folder_paths.get_full_path_or_raise('diffusion_models', unet_name)
        model = sd.load_diffusion_model(path, disable_dynamic=compact)
        if lora_name != '(none)':
            model, = nodes.LoraLoaderModelOnly().load_lora_model_only(model, lora_name, 1.0)
        if window_frames:
            model, = MiniMaxH3ContextWindowsNode.execute(model, window_frames, overlap_frames, 'pyramid', True).result
        sigmas, = BasicScheduler.execute(model, 'simple', steps, 1).result
        guider, = BasicGuider.execute(model, conditioning).result
        sampler, = KSamplerSelect.execute('res_multistep').result
        noise, = RandomNoise.execute(seed).result
        sampled, _ = SamplerCustomAdvanced.execute(noise, guider, sampler, sigmas, latent).result
        return (sampled,)

    def decode_stage(vae_name, latent):
        vae, = nodes.VAELoader().load_vae(vae_name)
        return nodes.VAEDecode().decode(vae, latent)

    def shrink_reference(images, max_edge):
        height, width = images.shape[1:3]
        scale = max_edge / max(height, width) if max(height, width) else 1
        if scale >= 1:
            return images
        return common_upscale(images.movedim(-1, 1), max(1, round(width * scale)), max(1, round(height * scale)),
                              'area', 'disabled').movedim(1, -1)

    class ReferenceVideo(VideoFromFile):
        def __init__(self, original, max_edge):
            start, duration = original.get_active_trim_window()
            super().__init__(original.get_stream_source(), start_time=start, duration=duration,
                             crop=original.get_active_crop_rect())
            self.max_edge = max_edge

        def _decode_frames(self, container, video_stream, audio_stream, audio_frames, _alphas):
            if compact:
                video_stream.thread_count = 2
            # KEEP: Resize before ComfyUI stores the frame batch. Use its decoder for timing, rotation and audio.
            for frame in super()._decode_frames(container, video_stream, audio_stream, audio_frames, deque(maxlen=0)):
                source = torch.from_numpy(frame).unsqueeze(0)
                image = source.float().div_(255) if source.dtype == torch.uint8 else source
                yield shrink_reference(image, self.max_edge)[0].numpy()

    class HearClearH3PrepareVideo:
        @classmethod
        def INPUT_TYPES(cls):
            return {'required': {'video': ('VIDEO',),
                                 'max_edge': ('INT', {'default': 224, 'min': 32, 'max': 768, 'step': 16})}}

        RETURN_TYPES = ('IMAGE', 'AUDIO', 'FLOAT')
        RETURN_NAMES = ('images', 'audio', 'fps')
        FUNCTION = 'execute'
        CATEGORY = 'HearClear/MiniMax H3'

        def execute(self, video, max_edge):
            if video.get_duration() > 5.2:
                raise ValueError('Trim the H3 reference video to at most 5.2 seconds before preparing it.')
            from_file = isinstance(video, VideoFromFile)
            components = ReferenceVideo(video, max_edge).get_components() if from_file else video.get_components()
            images = components.images if from_file else shrink_reference(components.images, max_edge)
            return images, components.audio, float(components.frame_rate)

    class HearClearH3Condition:
        @classmethod
        def INPUT_TYPES(cls):
            return {'required': {
                'video': ('IMAGE',), 'photo': ('IMAGE',),
                'vae_name': model_names('vae', 'minimax_h3_video_vae'),
                'clip_name': model_names('text_encoders', 'qwen3vl_32b_minimax_h3'),
                'prompt': ('STRING', {'multiline': True}),
                'width': ('INT', {'default': 160 if compact else 192, 'min': 32, 'max': 1344, 'step': 32}),
                'height': ('INT', {'default': 288 if compact else 320, 'min': 32, 'max': 1344, 'step': 32}),
                'length': ('INT', {'default': 22, 'min': 5, 'max': 124, 'step': 17}),
            }, 'optional': {'source_fps': ('FLOAT', {'default': 24.0, 'min': 1.0, 'max': 240.0})}}

        RETURN_TYPES = ('CONDITIONING', 'LATENT')
        FUNCTION = 'execute'
        CATEGORY = 'HearClear/MiniMax H3'

        def execute(self, video, photo, vae_name, clip_name, prompt, width, height, length, source_fps=24):
            if not math.isfinite(source_fps) or source_fps <= 0:
                raise ValueError('Invalid source frame rate.')
            count = min(length, math.ceil(len(video) * 24 / source_fps))
            indices = (torch.arange(count, device=video.device) * (source_fps / 24)).long()
            reference_video = video.index_select(0, indices.clamp_max(len(video) - 1))
            references, blocks, latent = run_stage('H3 Reference Encode', reference_stage, reference_video, photo, vae_name,
                                                    prompt, width, height, length)
            positive = run_stage('H3 Text Encode', text_stage, clip_name, prompt, references, blocks)
            return positive, latent

    class HearClearH3Sample:
        @classmethod
        def INPUT_TYPES(cls):
            return {'required': {
                'unet_name': model_names('diffusion_models', 'minimax_h3_ref2va'),
                'conditioning': ('CONDITIONING',), 'latent': ('LATENT',),
                'steps': ('INT', {'default': 4, 'min': 1, 'max': 32}),
                'seed': ('INT', {'default': 0, 'min': 0, 'max': 2**53 - 1}),
                'lora_name': (['(none)', *folder_paths.get_filename_list('loras')],),
                'window_frames': ('INT', {'default': 0, 'min': 0, 'max': 124}),
                'overlap_frames': ('INT', {'default': 5, 'min': 5, 'max': 107, 'step': 17}),
            }}

        RETURN_TYPES = ('LATENT',)
        FUNCTION = 'execute'
        CATEGORY = 'HearClear/MiniMax H3'

        def execute(self, unet_name, conditioning, latent, steps, seed, lora_name, window_frames, overlap_frames):
            if window_frames and (window_frames < 22 or window_frames % 17 != 5 or
                                  overlap_frames >= window_frames or overlap_frames % 17 != 5):
                raise ValueError('MiniMax H3 windows and overlap must be 17n+5 frames, with a window of at least 22 frames and a smaller overlap.')
            with sampling_policy():
                return run_stage('H3 Diffusion', sample_stage, unet_name, conditioning, latent, steps, seed, lora_name,
                                 window_frames, overlap_frames)

    class HearClearH3Decode:
        @classmethod
        def INPUT_TYPES(cls):
            return {'required': {'vae_name': model_names('vae', 'minimax_h3_video_vae'), 'latent': ('LATENT',)}}

        RETURN_TYPES = ('IMAGE',)
        FUNCTION = 'execute'
        CATEGORY = 'HearClear/MiniMax H3'

        def execute(self, vae_name, latent):
            return run_stage('H3 Video Decode', decode_stage, vae_name, latent)

    for cls, label in ((HearClearH3PrepareVideo, 'H3 Prepare Reference Video'), (HearClearH3Condition, 'H3 Encode References and Text'),
                       (HearClearH3Sample, 'H3 Sample in Stages'), (HearClearH3Decode, 'H3 Decode Video')):
        nodes.NODE_CLASS_MAPPINGS[cls.__name__] = cls
        nodes.NODE_DISPLAY_NAME_MAPPINGS[cls.__name__] = f'HearClear {label}'
    return True
