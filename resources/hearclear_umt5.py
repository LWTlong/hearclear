"""Bounded CPU inference for Comfy-Org's scaled FP8 Wan UMT5 encoder, plain text only."""
import math

import torch
from torch.nn import functional as F
from safetensors import safe_open
from safetensors.torch import save_file
from sentencepiece import SentencePieceProcessor


def relative_buckets(length):
    positions = torch.arange(length)
    offset = positions[None, :] - positions[:, None]
    distance = offset.abs()
    far = 8 + (8 * torch.log(distance.clamp_min(8) / 8) / math.log(16)).long()
    return 16 * (offset > 0).long() + torch.where(distance < 8, distance, far.clamp_max(15))


def project(x, weights, name):
    matrix = weights.get_tensor(name + '.weight').float()
    matrix.mul_(weights.get_tensor(name + '.scale_weight'))
    return F.linear(x, matrix)


def block(x, weights, layer, buckets, lengths):
    prefix = f'encoder.block.{layer}.layer.'
    norm = lambda value, index: F.rms_norm(value, (value.shape[-1],),
        weights.get_tensor(prefix + str(index) + '.layer_norm.weight').float(), eps=1e-6)
    attention = prefix + '0.SelfAttention.'
    y = norm(x, 0)
    batch, size, width = y.shape
    bias = weights.get_tensor(attention + 'relative_attention_bias.weight').float()[buckets]
    bias = bias.permute(2, 0, 1).unsqueeze(0)
    mask = torch.arange(size)[None, :] >= lengths[:, None]
    bias = bias.masked_fill(mask[:, None, None, :], -torch.inf)
    q, k, v = (project(y, weights, attention + name).view(batch, size, -1, 64).transpose(1, 2)
               for name in ('q', 'k', 'v'))
    # UMT5 uses unscaled dot products and a separate learned position bias per layer.
    y = F.scaled_dot_product_attention(q, k, v, attn_mask=bias, scale=1.0)
    x = x + project(y.transpose(1, 2).reshape(batch, size, width), weights, attention + 'o')
    y = norm(x, 1)
    dense = prefix + '1.DenseReluDense.'
    gated = F.gelu(project(y, weights, dense + 'wi_0'), approximate='tanh')
    gated.mul_(project(y, weights, dense + 'wi_1'))
    return x + project(gated, weights, dense + 'wo')


@torch.inference_mode()
def encode(path, prompts, output, progress):
    with safe_open(path, framework='pt', device='cpu') as weights:
        tokenizer = SentencePieceProcessor(model_proto=weights.get_tensor('spiece_model').numpy().tobytes())
        ids = [tokenizer.encode(text, add_eos=True) for text in prompts]
        lengths = torch.tensor(list(map(len, ids)))
        size = int(lengths.max())
        if size > 512:
            raise ValueError('long_prompt')
        # Read only the referenced rows of the 2 GiB embedding table. Never cast the whole table.
        tokens = torch.tensor([row + [0] * (size - len(row)) for row in ids])
        x = weights.get_tensor('shared.weight').index_select(0, tokens.flatten()).float().view(len(ids), size, 4096)
    buckets = relative_buckets(size)
    # Reopening the mapping drops the previous layer's resident pages even on Windows.
    for layer in range(24):
        with safe_open(path, framework='pt', device='cpu') as weights:
            # Only the final embeddings need padding to 512. Bound attention scratch on longer scripts.
            chunk = max(1, 131072 // size ** 2)
            for start in range(0, len(prompts), chunk):
                rows = slice(start, start + chunk)
                x[rows] = block(x[rows], weights, layer, buckets, lengths[rows])
        progress(layer + 1)
    with safe_open(path, framework='pt', device='cpu') as weights:
        x = F.rms_norm(x, (4096,), weights.get_tensor('encoder.final_layer_norm.weight').float(), eps=1e-6)
    if not torch.isfinite(x).all():
        raise ValueError('text')
    # Save the valid part only. The sampler restores the zero padding expected by Wan.
    save_file({str(i): x[i:i+1, :length].contiguous() for i, length in enumerate(lengths.tolist())}, output)
