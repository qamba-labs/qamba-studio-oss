"""Film grain: Gaussian and luma-led, with the default's luma energy held.

The pass was uniform noise at one strength on all three planes. What is pinned
here is what a reader cannot see in a single frame: the DISTRIBUTION (a uniform
distribution has no tails past 1.73 standard deviations, a Gaussian does), the
balance between brightness and colour grain, that the default keeps roughly the
grain it always had, and that the change re-keys exactly the clips that run it.
"""
import hashlib
import json
import os
import shutil
import statistics
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from handlers import post  # noqa: E402
from handlers import render  # noqa: E402

@pytest.fixture(autouse=True)
def _keys_as_they_were(monkeypatch):
    """These pin keys against the ones written before each feature. A newer
    ffmpeg adds its own (media.ffmpeg_converts_unlabelled), so the machine
    running them must not decide the answer."""
    monkeypatch.setattr(render.media, "ffmpeg_converts_unlabelled", lambda: False)

ASSET = {"b2_key": "blocks/b1.mp4"}
CLIP = {"in_ms": 0, "out_ms": 4000, "ops": []}


# --------------------------------------------------------------- the filter --
def test_the_default_is_gaussian_luma_led_and_temporal():
    import re
    vf = post.grain_filter(8)
    flags = re.findall(r"c\df=([a-z+]+)", vf)
    assert flags and all("u" not in f for f in flags), \
        "a `u` flag makes the noise uniform again"
    assert "allf" not in vf and "alls" not in vf, "one strength on every plane is the old filter"
    assert "c0s=5" in vf and "c1s=3" in vf and "c2s=3" in vf
    for comp in ("c0f=t", "c1f=t", "c2f=t"):
        assert comp in vf, "grain has to change every frame"
    assert vf.endswith("format=yuv420p")


def test_zero_strength_is_no_grain_and_luma_always_leads():
    assert "c0s=0:" in post.grain_filter(0) and "c1s=0:" in post.grain_filter(0)
    for s in (2, 4, 8, 12, 20):
        vf = post.grain_filter(s)
        luma = int(vf.split("c0s=")[1].split(":")[0])
        chroma = int(vf.split("c1s=")[1].split(":")[0])
        assert 0 < chroma <= luma, s


def test_the_stored_op_still_means_the_default_grain():
    """`grain: true` carries no strength of its own — the chain calls the
    applier with its default, so the default is what the op MEANS."""
    import inspect
    assert inspect.signature(post.apply_grain).parameters["strength"].default == 8


# ------------------------------------------------------------ the cache key --
def _legacy(ops):
    payload = {"b2": ASSET["b2_key"], "in": 0, "out": 4000, "ops": [],
               "fps": 24, "w": 1920, "h": 1080, "post": ops, "pipe": 2}
    return hashlib.sha1(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def test_a_grain_clip_is_re_keyed_because_its_picture_changed():
    assert render.op_hash(ASSET, CLIP, 24, 1920, 1080, {"grain": True}) != _legacy(["grain"])
    assert render.POST_OP_VERSIONS["grain"] == 2


def test_a_chain_without_grain_keeps_its_entry():
    assert render.op_hash(ASSET, CLIP, 24, 1920, 1080, {"upscale": True}) == _legacy(["upscale"])
    assert render.op_hash(ASSET, CLIP, 24, 1920, 1080, {"color_match": True}) \
        == _legacy(["color_match"])


# ---------------------------------------------------------- the real binary --
needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                  reason="ffmpeg is not installed")
W = H = 128
N = 8


def _planes(vf):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
         f"color=c=0x808080:s={W}x{H}:r=24:d={N / 24}",
         "-vf", f"format=yuv420p,{vf}", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
        capture_output=True, check=True).stdout
    fs = W * H * 3 // 2
    ys, us = [], []
    for k in range(len(raw) // fs):
        fr = raw[k * fs:(k + 1) * fs]
        ys.extend(fr[:W * H])
        us.extend(fr[W * H:W * H + W * H // 4])
    return ys, us


@needs_ffmpeg
def test_the_default_keeps_the_luma_grain_it_always_had():
    old_y, old_u = _planes("noise=alls=8:allf=t+u")
    new_y, new_u = _planes(post.grain_filter(8))
    so, sn = statistics.pstdev(old_y), statistics.pstdev(new_y)
    assert 0.8 * so < sn < 1.3 * so, (so, sn)
    # Luma-led: the colour grain is well under the brightness grain, where the
    # old filter had them equal.
    assert statistics.pstdev(new_u) < 0.7 * sn
    assert statistics.pstdev(old_u) > 0.9 * so
    # Grey stays grey — the noise is centred on the picture it is added to
    # (mid-grey RGB is Y 126 in limited range, not 128).
    base_y, _ = _planes("null")
    assert abs(statistics.fmean(new_y) - statistics.fmean(base_y)) < 0.5


@needs_ffmpeg
def test_the_new_grain_has_tails_the_uniform_one_cannot_have():
    """A uniform distribution stops at sqrt(3) standard deviations. A Gaussian
    puts a few percent of its samples past 2."""
    def tail(values):
        m, s = statistics.fmean(values), statistics.pstdev(values)
        return sum(1 for v in values if abs(v - m) > 2 * s) / len(values)
    old_y, _ = _planes("noise=alls=8:allf=t+u")
    new_y, _ = _planes(post.grain_filter(8))
    assert tail(old_y) < 0.001
    assert tail(new_y) > 0.01
