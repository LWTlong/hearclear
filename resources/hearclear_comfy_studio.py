"""Host the bundled ComfyUI frontend and scheduler in HearClear's private workspace."""
import asyncio
import hmac
import json
import os
from pathlib import Path
import re
import runpy
import socket
import sys
import threading
import time

channel = sys.stdout
sys.stdout = sys.stderr
engine, workspace, profile = sys.argv[1:]
workspace = Path(workspace)
secret = sys.stdin.buffer.readline(80).strip()
if not re.fullmatch(rb'[0-9a-f]{64}', secret) or profile not in ('compact', 'balanced'):
    sys.exit(1)


def watch_parent():
    if sys.platform == 'win32':
        import ctypes
        import msvcrt
        # KEEP: Poll the Windows pipe without a pending read. A blocking stdin read can stall NumPy's DLL initialization.
        handle = ctypes.c_void_p(msvcrt.get_osfhandle(sys.stdin.fileno()))
        while ctypes.windll.kernel32.PeekNamedPipe(handle, None, 0, None, None, None):
            time.sleep(0.5)
    else:
        sys.stdin.buffer.read(1)
    os._exit(0)


threading.Thread(target=watch_parent, daemon=True).start()


def report(phase, **details):
    print(json.dumps(dict(phase=phase, **details)), file=channel, flush=True)


def available_commit():
    if sys.platform != 'win32':
        return None
    import ctypes

    class MemoryStatus(ctypes.Structure):
        _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong)] + [
            (name, ctypes.c_ulonglong) for name in ('total_phys', 'avail_phys', 'total_commit', 'avail_commit',
                                                   'total_virtual', 'avail_virtual', 'avail_extended')
        ]

    memory = MemoryStatus()
    memory.length = ctypes.sizeof(memory)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(memory)):
        return memory.avail_commit
    return None


def bind_local():
    port_file = workspace / 'port'
    remembered = 0
    if port_file.is_file() and port_file.stat().st_size < 8:
        try:
            remembered = int(port_file.read_text(encoding='ascii'))
            if not 1024 <= remembered <= 65535:
                remembered = 0
        except (OSError, ValueError):
            pass
    local = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if sys.platform == 'win32':
        local.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        local.bind(('127.0.0.1', remembered))
    except OSError:
        if not remembered:
            local.close()
            raise
        local.bind(('127.0.0.1', 0))
    port_file.write_text(str(local.getsockname()[1]), encoding='ascii')
    return local


def run():
    for name in ('input', 'output', 'user', 'scratch'):
        (workspace / name).mkdir(exist_ok=True)
    os.environ['CUDA_VISIBLE_DEVICES'] = '0'
    os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
    os.environ['DO_NOT_TRACK'] = '1'
    sys.path.insert(0, engine)
    sys.argv = [str(Path(engine) / 'main.py'), '--offline', '--disable-all-custom-nodes', '--disable-auto-launch',
                '--listen', '127.0.0.1', '--port', '0', '--enable-assets', '--max-upload-size', '512',
                '--user-directory', str(workspace / 'user'), '--input-directory', str(workspace / 'input'),
                '--output-directory', str(workspace / 'output'), '--temp-directory', str(workspace / 'scratch'),
                '--preview-method', 'none']
    if profile == 'compact':
        sys.argv += ['--lowvram', '--cache-none', '--reserve-vram', '2',
                     '--vram-headroom', '1.25', '--async-offload', '1']
    else:
        sys.argv += ['--cache-ram', '3', '5', '--reserve-vram', '1']

    import main as comfy
    from aiohttp import web
    import psutil

    loop, server, _ = comfy.start_comfyui()
    queue = server.prompt_queue
    mib = 1024 ** 2
    last_busy = time.monotonic()
    released = False
    closing = False
    stage = None

    def set_stage(label):
        nonlocal stage
        stage = label

    import nodes

    resources = Path(__file__).parent
    register_h3 = runpy.run_path(str(resources / 'hearclear_comfy_h3.py'))['register']
    templates = {}
    if register_h3(profile, set_stage):
        templates['hearclear_h3_workflow.json'] = 'HearClear H3 - 分阶段参考生成.json'
    if {'ConcatenateVideo', 'LoadAudio'} <= nodes.NODE_CLASS_MAPPINGS.keys():
        templates['hearclear_stitch_workflow.json'] = 'HearClear - 拼接视频片段.json'
    workflows = workspace / 'user' / 'default' / 'workflows'
    for resource, name in templates.items():
        workflows.mkdir(parents=True, exist_ok=True)
        template = (resources / resource).read_bytes()
        try:
            with (workflows / name).open('xb') as file:
                file.write(template)
        except FileExistsError:
            pass

    def release_models():
        queue.set_flag('unload_models', True)
        queue.set_flag('free_memory', True)

    def active_node(running):
        if len(running) != 1:
            return None
        name = stage or running[0][2].get(server.last_node_id, {}).get('class_type')
        return name if isinstance(name, str) and re.fullmatch(r'[a-zA-Z0-9_. -]{1,80}', name) else None

    async def status(_request):
        running, pending = queue.get_current_queue_volatile()
        commit = available_commit()
        return web.json_response(dict(running=len(running), pending=len(pending), node=active_node(running),
                                      commitFree=commit // mib if commit is not None else None))

    async def free(_request):
        if any(queue.get_current_queue_volatile()):
            raise web.HTTPConflict(text='Wait for the local render queue to empty.')
        release_models()
        return web.Response(status=204)

    async def shutdown(_request):
        nonlocal closing
        closing = True
        queue.wipe_queue()
        if queue.get_current_queue_volatile()[0]:
            queue.interrupt_prompt(None)
        return web.Response(status=204)

    async def manage_resources():
        nonlocal last_busy, released
        low_samples = 0
        while True:
            await asyncio.sleep(0.75)
            running, pending = queue.get_current_queue_volatile()
            if closing and not running:
                return
            if running or pending:
                last_busy = time.monotonic()
                released = False
                ram = psutil.virtual_memory().available
                commit = available_commit()
                low = ram < 256 * mib or (commit is not None and commit < 768 * mib)
                low_samples = low_samples + 1 if running and low else 0
                if low_samples >= 2:
                    report('memory', node=active_node(running), ramFree=ram // mib,
                           commitFree=commit // mib if commit is not None else None)
                    os._exit(3)
            elif not released and time.monotonic() - last_busy >= 45:
                release_models()
                released = True

    with bind_local() as local:
        port = local.getsockname()[1]
        host = f'127.0.0.1:{port}'
        origin = f'http://{host}'

        @web.middleware
        async def private_workspace(request, handler):
            token = request.headers.get('X-HearClear-Studio') or request.cookies.get('hearclear_studio', '')
            if request.host != host or request.headers.get('Origin', origin) != origin or not hmac.compare_digest(token.encode(), secret):
                raise web.HTTPForbidden()
            if request.method == 'POST' and request.path in ('/prompt', '/api/prompt'):
                if request.content_length is None or request.content_length > 4 * mib:
                    raise web.HTTPRequestEntityTooLarge(max_size=4 * mib, actual_size=request.content_length or 0)
                if closing:
                    return job_error(503, '正在退出 ComfyUI 工作区。')
                if sum(map(len, queue.get_current_queue_volatile())) >= 8:
                    return job_error(429, '本地队列已有 8 个任务，请等待当前任务结束。')
                commit = available_commit()
                if psutil.virtual_memory().available < 1536 * mib or (commit is not None and commit < 1536 * mib):
                    return job_error(503, '可用内存不足。请释放至少 1.5 GiB 的系统内存和可提交内存。')
            return await handler(request)

        def job_error(code, message):
            return web.json_response({'error': {'message': message, 'details': '', 'type': 'hearclear_resource_limit'},
                                      'node_errors': {}}, status=code)

        server.app.middlewares.insert(0, private_workspace)
        server.app.router.add_get('/hearclear/status', status)
        server.app.router.add_post('/hearclear/release', free)
        server.app.router.add_post('/hearclear/shutdown', shutdown)
        server.address, server.port = '127.0.0.1', port

        async def serve():
            await server.setup()
            runner = web.AppRunner(server.app, access_log=None, shutdown_timeout=1)
            await runner.setup()
            publisher = asyncio.create_task(server.publish_loop())
            try:
                site = web.SockSite(runner, local)
                await site.start()
                report('ready', port=port)
                await manage_resources()
            finally:
                publisher.cancel()
                await asyncio.gather(publisher, return_exceptions=True)
                await runner.cleanup()
                if server.client_session:
                    await server.client_session.close()

        try:
            loop.run_until_complete(serve())
        finally:
            server.asset_manager.shutdown()


try:
    run()
except Exception:
    import traceback
    traceback.print_exc()
    report('error')
    sys.exit(1)
