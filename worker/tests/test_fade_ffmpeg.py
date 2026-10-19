"""A clip's fade and opacity on the base lane, through the real binary (ED-4, ED-11).

The preview paints the base lane's fade and opacity as `brightness()` —
`src/lib/layerLook.ts`, whose ramp is `mix.fadeGainAt`, pinned case for case
to `mix.fade_gain_at` here. So the render is right exactly when a white
clip's delivered brightness at an instant IS that gain: read off the picture
at the start, the middle and the end of each ramp, and off the sound too,
which takes the same ramp.
"""
import math
import shutil
import struct
import subprocess

import pytest

import mix
from handlers.render import build_clip_filter

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")

W, H, SLOT = 320, 180, 3000


def _render(tmp_path, ops):
    src = tmp_path / "white.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                    "-i", f"color=c=white:s={W}x{H}:r=24:d=3",
                    "-f", "lavfi", "-i", "sine=f=440:sample_rate=48000:d=3",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", str(src)], check=True)
    vf, af = build_clip_filter(ops, width=W, height=H, fps=24, has_audio=True,
                               in_ms=0, out_ms=SLOT, slot_ms=SLOT)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-vf", vf, "-af", af,
                    "-t", f"{SLOT / 1000:.3f}", "-c:v", "libx264", "-crf", "0",
                    "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", str(tmp_path / "out.mov")],
                   check=True)
    return str(tmp_path / "out.mov")


def _luma(path, t):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.4f}", "-i", path, "-frames:v", "1",
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         check=True, capture_output=True).stdout
    i = (H // 2 * W + W // 2) * 3
    return raw[i] / 255.0


def _amp(path, t, win=0.02):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t - win / 2:.4f}", "-t", f"{win:.4f}",
                          "-i", path, "-map", "0:a", "-ac", "1", "-f", "s16le", "-"],
                         check=True, capture_output=True).stdout
    s = struct.unpack(f"<{len(raw) // 2}h", raw)
    return max(abs(v) for v in s) / 32767.0 if s else 0.0


def test_a_fade_in_and_out_ramps_the_picture_by_the_previews_gain(tmp_path):
    ops = [{"op": "fade", "in_ms": 1000, "out_ms": 1000}]
    out = _render(tmp_path, ops)
    clip = {"t_start_ms": 0, "duration_ms": SLOT, "ops": ops}
    # frame instants (24 fps) at the ramps' start, middle and end, and between
    for ms in (0, 250, 500, 1000, 1500, 2000, 2500, 2958):
        want = mix.fade_gain_at(clip, ms)
        got = _luma(out, ms / 1000.0)
        assert abs(got - want) <= 0.03, (ms, got, want)


def test_the_sound_takes_the_same_ramp(tmp_path):
    ops = [{"op": "fade", "in_ms": 1000, "out_ms": 1000}]
    out = _render(tmp_path, ops)
    clip = {"t_start_ms": 0, "duration_ms": SLOT, "ops": ops}
    full = _amp(out, 1.5)
    assert full > 0.05
    for ms in (250, 500, 750, 2250, 2750):
        want = mix.fade_gain_at(clip, ms)
        assert abs(_amp(out, ms / 1000.0) / full - want) <= 0.06, ms


def test_a_black_fade_is_the_same_pixels_on_the_base_lane(tmp_path):
    a = _render(tmp_path, [{"op": "fade", "in_ms": 1000, "out_ms": 0}])
    la = _luma(a, 0.5)
    b = _render(tmp_path, [{"op": "fade", "in_ms": 1000, "out_ms": 0, "kind": "black"}])
    assert abs(_luma(b, 0.5) - la) < 0.01


def test_opacity_on_the_base_lane_darkens_toward_the_black_under_it(tmp_path):
    out = _render(tmp_path, [{"op": "transform", "opacity": 0.4}])
    assert abs(_luma(out, 1.0) - 0.4) <= 0.03
    # composed with a fade, the two multiply — layerLook's `op * g`
    out = _render(tmp_path, [{"op": "transform", "opacity": 0.5},
                             {"op": "fade", "in_ms": 1000, "out_ms": 0}])
    assert abs(_luma(out, 0.5) - 0.25) <= 0.03
    assert not math.isnan(_luma(out, 2.0))
