"""The Transform op, through the real binary (research/maestro2/editor-llm-lora-perf.md ED-3).

It ran on the NATIVE-size source and always ended in a crop to the timeline
frame, and `vf_crop` refuses a region bigger than its input — so a clip scaled
below 100%, or rotated on a take smaller than the frame, failed the whole
`tl_render` at its last step. Each case here failed before the fix.

The picture is a solid colour on black, so where it lands can be READ off the
output rather than assumed: the bounding box of the coloured pixels.
"""
import shutil
import subprocess

import pytest

from handlers.render import build_clip_filter

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")

W, H = 1280, 720


def _render(tmp_path, src_w, src_h, ops):
    src = tmp_path / f"src_{src_w}x{src_h}.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"color=c=red:s={src_w}x{src_h}:r=24:d=0.5",
                    "-pix_fmt", "yuv420p", str(src)], check=True)
    vf, _ = build_clip_filter(ops, width=W, height=H, fps=24, has_audio=False)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(src), "-vf", vf,
                          "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         check=True, capture_output=True).stdout
    assert len(raw) == W * H * 3, "the output is the timeline frame"
    xs, ys = [], []
    for y in range(0, H, 2):
        row = raw[y * W * 3:(y + 1) * W * 3]
        for x in range(0, W, 2):
            r, g, b = row[3 * x], row[3 * x + 1], row[3 * x + 2]
            if r > 150 and g < 90 and b < 90:
                xs.append(x)
                ys.append(y)
    assert xs, "the picture is still in the frame"
    return min(xs), min(ys), max(xs), max(ys)


def near(a, b, tol=6):
    return abs(a - b) <= tol


def test_half_scale_is_centred_not_a_crash(tmp_path):
    # 1280x704 fitted into 1280x720 is the whole width, 704 tall; at 0.5 it is
    # 640x352 in the middle of the frame
    x0, y0, x1, y1 = _render(tmp_path, 1280, 704, [{"op": "transform", "scale": 0.5}])
    assert near(x0, 320) and near(x1, 958), (x0, x1)
    assert near(y0, 184) and near(y1, 534), (y0, y1)


def test_rotation_on_a_smaller_take(tmp_path):
    # 864x480 on a 720p cut: fitted to 1280x711, then turned 5 degrees. Before
    # the fix, the crop asked the unfitted 864-wide picture for 1280 columns.
    x0, y0, x1, y1 = _render(tmp_path, 864, 480, [{"op": "transform", "rotate": 5}])
    # a turned rectangle reaches past its upright box on both axes, and the
    # frame clips it back to 1280x720
    assert x0 <= 4 and x1 >= W - 6
    assert y0 <= 4 and y1 >= H - 6


def test_portrait_source_on_a_landscape_cut(tmp_path):
    # 720x1280 fitted into 720p is 405x720, pillarboxed; at 0.8 it is 324x576
    x0, y0, x1, y1 = _render(tmp_path, 720, 1280, [{"op": "transform", "scale": 0.8}])
    assert near(x0, 478) and near(x1, 800), (x0, x1)
    assert near(y0, 72) and near(y1, 646), (y0, y1)


def test_an_offset_moves_the_picture_right_and_down(tmp_path):
    x0, y0, x1, y1 = _render(tmp_path, 1280, 720,
                             [{"op": "transform", "scale": 0.5, "tx": 100, "ty": 40}])
    assert near(x0, 420) and near(y0, 220), (x0, y0)

