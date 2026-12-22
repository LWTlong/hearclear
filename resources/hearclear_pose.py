"""Extract a single performer's timed body track without keeping the decoded clip in memory."""
import hashlib
from pathlib import Path

import av
import numpy as np
from PIL import Image, ImageDraw, ImageOps
import torch

FPS = 16
WEIGHT_SHA = 'fc266e953d2b302cdcbb9ae66f71f6b0d4649928bf02dc573961e361e4918926'
# COCO order plus a synthesized neck, with right and left sides in OpenPose colors.
EDGES = [(17, 6), (17, 5), (6, 8), (8, 10), (5, 7), (7, 9), (17, 12), (12, 14),
         (14, 16), (17, 11), (11, 13), (13, 15), (17, 0), (0, 2), (2, 4), (0, 1), (1, 3)]
COLORS = [(255, 0, 0), (255, 85, 0), (255, 170, 0), (255, 255, 0), (170, 255, 0), (85, 255, 0),
          (0, 255, 0), (0, 255, 85), (0, 255, 170), (0, 255, 255), (0, 170, 255), (0, 85, 255),
          (0, 0, 255), (85, 0, 255), (170, 0, 255), (255, 0, 255), (255, 0, 170), (255, 0, 85)]
JOINTS = [0, 15, 14, 17, 16, 5, 2, 6, 3, 7, 4, 11, 8, 12, 9, 13, 10, 1]


def frames(path, start, count):
    fmt = 'matroska' if Path(path).suffix.lower() in ('.mkv', '.webm') else 'mov'
    with open(path, 'rb') as file, av.open(file, format=fmt, options={'protocol_whitelist': 'pipe'}) as video:
        stream = video.streams.video[0]
        codec = stream.codec_context
        if codec.width * codec.height > 4096 * 2304:
            raise ValueError('resolution')
        codec.thread_count = 2
        base = stream.start_time or 0
        if start:
            video.seek(base + int(start / stream.time_base), stream=stream, backward=True)
        index = 0
        previous = None
        prev_time = -1
        for frame in video.decode(stream):
            if frame.pts is None:
                continue
            time = float((frame.pts - base) * stream.time_base)
            if time < start - 0.2:
                continue
            if frame.width * frame.height > 4096 * 2304:
                raise ValueError('resolution')
            while index < count and start + index / FPS <= time + 1e-6:
                target = start + index / FPS
                if previous is not None and target - prev_time < time - target:
                    nearest, gap = previous, target - prev_time
                else:
                    nearest, gap = frame, time - target
                if gap > 0.15:
                    raise ValueError('short_video')
                edge = max(nearest.width, nearest.height)
                scale = min(1., 640 / edge)
                image = nearest.reformat(width=max(1, round(nearest.width * scale)),
                                         height=max(1, round(nearest.height * scale)), format='rgb24').to_image()
                if nearest.rotation:
                    image = image.rotate(nearest.rotation, expand=True)
                yield image
                index += 1
            if index == count:
                return
            previous, prev_time = frame, time
        # Wan uses 4n+1 samples. The extra boundary sample can lie exactly at EOF.
        if index != count - 1 or start + index / FPS - prev_time > 0.15:
            raise ValueError('short_video')


def select_actor(boxes, scores, previous, anchor):
    if not len(boxes):
        return None
    centers = (boxes[:, 2:] + boxes[:, :2]) / 2
    areas = np.prod(boxes[:, 2:] - boxes[:, :2], axis=1)
    if previous is None:
        if anchor is None:
            return int(np.argmax(areas * scores))
        return int(np.argmin(abs(centers[:, 0] - anchor)))
    intersection = np.maximum(0, np.minimum(boxes[:, 2:], previous[2:]) - np.maximum(boxes[:, :2], previous[:2]))
    overlap = intersection.prod(axis=1)
    area = np.prod(previous[2:] - previous[:2])
    iou = overlap / np.maximum(areas + area - overlap, 1e-6)
    distance = np.linalg.norm(centers - (previous[2:] + previous[:2]) / 2, axis=1)
    rank = iou - distance + 0.1 * scores
    best = int(np.argmax(rank))
    return best if iou[best] >= 0.12 or distance[best] < 0.08 else None


def bridge_joints(track):
    # Crossing arms and turns can hide just one keypoint. Only bridge short internal gaps.
    for joint in range(track.shape[1]):
        good = np.flatnonzero(np.isfinite(track[:, joint]).all(axis=1))
        for a, b in zip(good, good[1:]):
            if 1 < b - a <= 4:
                track[a+1:b, joint] = np.linspace(track[a, joint], track[b, joint], b - a + 1)[1:-1]
    return track


def extract(path, checkpoint, start, count, anchor, progress):
    from torchvision.models.detection import keypointrcnn_resnet50_fpn
    from torchvision.transforms.functional import to_tensor
    with open(checkpoint, 'rb') as file:
        if hashlib.file_digest(file, 'sha256').hexdigest() != WEIGHT_SHA:
            raise ValueError('pose_model')
        file.seek(0)
        weights = torch.load(file, weights_only=True, map_location='cpu')
    with torch.device('meta'):
        model = keypointrcnn_resnet50_fpn(weights=None, weights_backbone=None, min_size=384, max_size=640,
                                         box_score_thresh=0.75, box_detections_per_img=12)
    model.load_state_dict(weights, assign=True)
    del weights
    model.eval()
    track = []
    previous = None
    hits = 0
    last = -1
    for index, image in enumerate(frames(path, start, count)):
        result = model([to_tensor(image)])[0]
        boxes = result['boxes'].numpy() / np.array([*image.size, *image.size])
        selected = select_actor(boxes, result['scores'].numpy(), previous, anchor)
        if selected is not None:
            joints = result['keypoints'][selected, :, :2].numpy().copy()
            confidence = result['keypoints_scores'][selected].numpy()
            if (confidence[5:] > 1.5).sum() < 5:
                selected = None
        if selected is not None:
            previous = boxes[selected]
            neck = joints[[5, 6]].mean(0)
            points = np.vstack([joints, neck])
            points[np.r_[confidence, min(confidence[5:7])] < 1.5] = np.nan
            if last < 0:
                track.extend([points] * index)
            else:
                for j in range(last + 1, index):
                    track.append(track[last] + (points - track[last]) * ((j - last) / (index - last)))
            track.append(points)
            last = index
            hits += 1
        if index - last > 3:
            raise ValueError('lost_actor')
        progress(index + 1)
    if hits < 0.8 * count:
        raise ValueError('lost_actor')
    track.extend([track[-1]] * (count - len(track)))
    return bridge_joints(np.stack(track)), image.size, hits


def draw(points, source_size, size):
    canvas = Image.new('RGB', size)
    scale = min(w / s for w, s in zip(size, source_size))
    xy = points * scale + (np.array(size) - np.array(source_size) * scale) / 2
    brush = ImageDraw.Draw(canvas)
    radius = max(1, round(min(size) / 110))
    for (a, b), color in zip(EDGES, COLORS):
        if np.isfinite(xy[[a, b]]).all():
            brush.line([tuple(xy[a]), tuple(xy[b])], fill=tuple(int(c * 0.65) for c in color), width=radius * 2)
    for (x, y), color in zip(xy, JOINTS):
        if np.isfinite([x, y]).all():
            brush.ellipse((x - radius, y - radius, x + radius, y + radius), fill=COLORS[color])
    return canvas


def write_mp4(path, images, size):
    with av.open(str(path), 'w', format='mp4') as output:
        stream = output.add_stream('libx264', rate=FPS)
        codec = stream.codec_context
        codec.width, codec.height = size
        codec.pix_fmt = 'yuv420p'
        codec.options = {'crf': '16', 'preset': 'fast', 'bf': '0'}
        for index, image in enumerate(images):
            frame = av.VideoFrame.from_image(image)
            frame.pts = index
            output.mux(stream.encode(frame))
        output.mux(stream.encode())


def photo(path, size):
    with Image.open(path, formats=['PNG', 'JPEG', 'WEBP']) as raw:
        if raw.width * raw.height > 25000000:
            raise ValueError('resolution')
        raw.draft('RGB', size)
        img = ImageOps.exif_transpose(raw).convert('RGBA')
        img = ImageOps.contain(img, size, Image.Resampling.LANCZOS)
        output = Image.new('RGB', size, (224, 224, 224))
        output.paste(img, ((size[0] - img.width) // 2, (size[1] - img.height) // 2), img)
        return torch.from_numpy(np.array(output)).float().unsqueeze(0) / 255
