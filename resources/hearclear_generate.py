"""Run the built-in ComfyUI Wan nodes in a private, single-job process."""
import gc
import json
import os
import sys

channel = sys.stdout
sys.stdout = sys.stderr
engine, output = map(os.path.abspath, sys.argv[1:])
sys.stdin.reconfigure(encoding='utf-8', errors='strict')
request = json.loads(sys.stdin.readline(16384))
models = request['models']
width, height, frames, fps, steps = request['preset']
headroom = 1280 * 1024 ** 2
sys.argv = [os.path.join(engine, 'main.py'), '--offline', '--disable-all-custom-nodes',
            '--lowvram', '--reserve-vram', '1.25', '--fp16-unet']
sys.path.insert(0, engine)


def report(phase, value=None):
    print(json.dumps([phase, value]), file=channel, flush=True)


def run():
    import comfy.options
    comfy.options.enable_args_parsing()
    from comfy_aimdo import control
    control.init(simple_vram_headroom=headroom)
    import torch
    if not torch.cuda.is_available():
        report('cuda')
        return

    from comfy import memory_management, model_management, model_patcher, utils
    from comfy_api.latest import Types
    import nodes
    from comfy_extras.nodes_hunyuan import EmptyHunyuanLatentVideo
    from comfy_extras.nodes_model_advanced import ModelSamplingSD3
    from comfy_extras.nodes_video import CreateVideo

    try:
        dynamic = control.init_devices([(torch.cuda.current_device(), headroom)])
    except TypeError:
        dynamic = control.init_devices([torch.cuda.current_device()])
    if dynamic:
        model_patcher.CoreModelPatcher = model_patcher.ModelPatcherDynamic
        memory_management.aimdo_enabled = True

    def release_models():
        model_management.unload_all_models()
        gc.collect()
        model_management.soft_empty_cache()

    torch.set_num_threads(min(6, os.cpu_count() or 1))
    torch.cuda.reset_peak_memory_stats()
    with torch.inference_mode():
        report('text')
        clip, = nodes.CLIPLoader().load_clip(models['text'], 'wan', 'default' if dynamic else 'cpu')
        encoder = nodes.CLIPTextEncode()
        positive, = encoder.encode(clip, request['prompt'])
        negative, = encoder.encode(clip, 'blurry, static, subtitles, text, watermark, distorted anatomy, low quality')
        del clip
        release_models()

        report('sample', 0)
        model, = nodes.UNETLoader().load_unet(models['diffusion'], 'default')
        model, = ModelSamplingSD3().patch(model, 8.0)
        latent = EmptyHunyuanLatentVideo.execute(width, height, frames).result[0]
        utils.set_progress_bar_global_hook(lambda value, total, preview, **_: report('sample', value))
        sampled, = nodes.KSampler().sample(model, request['seed'], steps, 6.0, 'uni_pc', 'simple', positive, negative, latent)
        utils.set_progress_bar_global_hook(None)
        del model, positive, negative, latent
        release_models()

        report('decode')
        vae, = nodes.VAELoader().load_vae(models['vae'])
        images, = nodes.VAEDecodeTiled().decode(vae, sampled, 256, 64, 24, 8)
        del vae, sampled
        release_models()
        if tuple(images.shape) != (frames, height, width, 3) or not torch.isfinite(images).all().item():
            raise RuntimeError('Invalid decoded video')

        report('encode')
        video = CreateVideo.execute(images, fps, chroma_subsampling='420').result[0]
        video.save_to(output, format=Types.VideoContainer.MP4, codec=Types.VideoCodec.H264)
        report('done', round(torch.cuda.max_memory_reserved() / (1024 ** 2)))


try:
    run()
except Exception as error:
    import traceback
    traceback.print_exc()
    message = str(error).lower()
    if isinstance(error, MemoryError) or any(token in message for token in ('out of memory', 'not enough memory', 'paging file')):
        report('memory')
    elif any(token in message for token in ('no kernel image', 'cuda driver', 'cuda initialization', 'cuda-capable device')):
        report('cuda')
    else:
        report('error')
    sys.exit(1)
