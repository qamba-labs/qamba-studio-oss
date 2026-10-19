"""Scoring frames for sharpness — the face recipe's fallback reference and the
opt-in sharp chain anchor both pick a frame this way.

Pinned against the real binary where it matters: the decode has to return the
frames that were asked for (the rawvideo muxer's constant-rate sync would fill
the gaps between selected frames with copies of the wrong ones), and the
scorer has to find the one sharp frame in a clip that is otherwise blurred.
"""
import math
import os
import random
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import media  # noqa: E402

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                  reason="ffmpeg is not installed")


# ------------------------------------------------------------ pure pieces ---
def test_the_laplacian_is_the_same_with_and_without_numpy(monkeypatch):
    pytest.importorskip("numpy")
    rng = random.Random(7)
    w, h = 64, 48
    buf = bytes(rng.randrange(256) for _ in range(w * h))
    fast = media.laplacian_variance(buf, w, h)
    monkeypatch.setitem(sys.modules, "numpy", None)     # import numpy -> ImportError
    slow = media.laplacian_variance(buf, w, h)
    assert fast > 0 and abs(fast - slow) / fast < 1e-9


def test_a_flat_frame_has_no_edges():
    assert media.laplacian_variance(bytes([90]) * (32 * 20), 32, 20) == 0.0
    assert media.laplacian_variance(b"\x00" * 4, 2, 2) == 0.0


def test_the_score_is_sharpness_then_exposure_then_recency():
    base = media.frame_score(100.0, 127.5)
    assert base == pytest.approx(math.log1p(100.0))
    assert media.frame_score(100.0, 0.0) == pytest.approx(math.log1p(100.0) - 1.0)
    assert media.frame_score(100.0, 127.5, recency=1.0) == pytest.approx(base + 0.7)
    assert media.frame_score(100.0, 127.5, recency=1.0, recency_weight=0) == \
        pytest.approx(base)


def test_tail_candidates_cover_the_last_1_75_seconds_and_keep_the_last_frame():
    c = media.tail_candidates(100, 24)
    assert c[0] == 100 - 42 and c[-1] == 99 and len(c) == 14
    assert c == sorted(set(c))
    assert media.tail_candidates(100, 24, window=6) == list(range(94, 100))
    assert media.tail_candidates(5, 24) == [0, 1, 2, 3, 4]
    # a slow clip still looks at least eight frames back
    assert media.tail_candidates(50, 2)[0] == 42
    assert media.tail_candidates(0, 24) == []


# -------------------------------------------------------- the real binary ---
W, H = 160, 96


@pytest.fixture
def blurred(tmp_path):
    """48 frames of testsrc2, blurred hard everywhere except frames 30 and 44."""
    out = str(tmp_path / "blur.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"testsrc2=s={W}x{H}:r=24:d=2", "-vf",
                    "gblur=sigma=6:enable='not(eq(n,30)+eq(n,44))'",
                    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", out],
                   check=True)
    return out


@needs_ffmpeg
def test_the_decode_returns_the_frames_asked_for(blurred):
    w, h, frames = media.gray_frames(blurred, [44, 0, 30, 30, 999])
    assert (w, h) == (256, 154)       # the clip's own aspect, on even numbers
    assert sorted(frames) == [0, 30, 44]
    lap = {i: media.laplacian_variance(b, w, h) for i, b in frames.items()}
    # the two sharp frames stand clear of the blurred one — so the bytes under
    # each index really are that frame, not a copy of a neighbour
    assert lap[30] > 4 * lap[0] and lap[44] > 4 * lap[0]


@needs_ffmpeg
def test_the_sharpest_frame_of_the_clip_is_found(blurred):
    assert media.sharpest_frame_index(blurred, samples=48) in (30, 44)
    assert media.frame_count(blurred) == 48


@needs_ffmpeg
def test_the_best_tail_frame_prefers_sharp_over_last(blurred, tmp_path):
    png = str(tmp_path / "anchor.png")
    got = media.best_tail_frame(blurred, png, window=8)
    assert got["index"] == 44 and got["from_end"] == 3 and got["frames"] == 48
    info = media.probe(png)
    assert (info["width"], info["height"]) == (W, H)


@needs_ffmpeg
def test_between_two_sharp_frames_the_later_one_wins(tmp_path):
    out = str(tmp_path / "two.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"testsrc2=s={W}x{H}:r=24:d=2", "-vf",
                    "gblur=sigma=6:enable='not(eq(n,40)+eq(n,46))'",
                    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", out],
                   check=True)
    got = media.best_tail_frame(out, str(tmp_path / "a.png"), window=8)
    assert got["index"] == 46
