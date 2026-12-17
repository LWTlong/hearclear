"""Embedded ComfyUI graph. The private pipe carries only block indices and scheduling signals."""
import asyncio
import json
import os
import sys

channel = sys.stdout
sys.stdout = sys.stderr
root = os.path.abspath(sys.argv[1])
sys.path.insert(0, root)
sys.argv = [os.path.join(root, 'main.py'), '--cpu', '--offline', '--disable-all-custom-nodes', '--cache-none']
import comfy.options
comfy.options.enable_args_parsing()
import execution
import nodes


def exchange(op, index):
    print(json.dumps([op, index]), file=channel, flush=True)
    if sys.stdin.readline().strip() != 'ok':
        raise RuntimeError('Job ended')


class Recognize:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'index': ('INT', {'min': 0, 'max': 17279})}}

    FUNCTION = 'run'
    RETURN_TYPES = ('HC_SPEECH',)
    CATEGORY = 'HearClear'

    def run(self, index):
        exchange('asr', index)
        return (index,)


class Translate:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'block': ('HC_SPEECH',), 'overlap': ('BOOLEAN',)}}

    FUNCTION = 'run'
    RETURN_TYPES = ('HC_TRANSLATED',)
    CATEGORY = 'HearClear'

    def run(self, block, overlap):
        # One recognition ahead keeps the GPU busy during CPU translation without growing a queue.
        if overlap:
            exchange('prefetch', block + 1)
        exchange('translate', block)
        return (block,)


class Timeline:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'block': ('HC_TRANSLATED',)}}

    FUNCTION = 'run'
    RETURN_TYPES = ()
    OUTPUT_NODE = True
    CATEGORY = 'HearClear'

    def run(self, block):
        exchange('publish', block)
        return ()


class LocalEvents:
    client_id = None
    last_node_id = None

    def send_sync(self, event, data, *args):
        if event == 'execution_error':
            raise RuntimeError('Workflow failed')


async def run_job(count, overlap):
    if type(count) is not int or not 0 < count <= 17280 or type(overlap) is not bool:
        raise ValueError('Invalid job')
    executor = execution.PromptExecutor(LocalEvents(), cache_type=execution.CacheType.NONE,
                                        cache_args={'ram': 0, 'ram_inactive': 0})
    for index in range(count):
        graph = {
            '1': {'class_type': 'HCRecognize', 'inputs': {'index': index}},
            '2': {'class_type': 'HCTranslate', 'inputs': {'block': ['1', 0], 'overlap': overlap and index + 1 < count}},
            '3': {'class_type': 'HCTimeline', 'inputs': {'block': ['2', 0]}},
        }
        run = await executor.execute_async(graph, str(index), execute_outputs=['3'])
        if not run.success:
            raise RuntimeError('Workflow failed')
    print(json.dumps(['done', count]), file=channel, flush=True)


nodes.NODE_CLASS_MAPPINGS.update(HCRecognize=Recognize, HCTranslate=Translate, HCTimeline=Timeline)
for job in sys.stdin:
    asyncio.run(run_job(*json.loads(job)))
