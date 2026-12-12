"""Overlapping restore windows, crossfaded (opt-in, POST_WINDOW_OVERLAP).

A long clip is split so no single pass exceeds VRAM, and every window restarts
the pass's temporal context — so an exact partition puts a seam mid-shot. The
opt-in overlap renders each window's lead-in twice and crossfades the two.
Pinned: the default is byte-for-byte the partition it always was, the windows
still fit the budget with their lead-in, the join keeps the clip's length and
lands every frame where it belongs, and the cache re-keys only when the
setting is on.
"""
import os
import re
import shutil
import statistics
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from handlers import post  # noqa: E402
from handlers import render  # noqa: E402

PX = 1000


# --------------------------------------------------------------- the plan ---
def test_off_by_default_and_identical_to_the_partition():
    assert post.POST_WINDOW_OVERLAP == 0
    for frames in (300, 331, 500):
        assert post.plan_windows(frames, PX, budget=127 * PX, overlap=0) \
            == post.plan_windows(frames, PX, budget=127 * PX)
    assert post.window_overlap(post.plan_windows(300, PX, budget=127 * PX)) == 0


def test_every_window_after_the_first_starts_early_and_still_fits():
    cap = 127
    for frames in (300, 331, 500, 1000):
        plan = post.plan_windows(frames, PX, budget=cap * PX, overlap=18)
        assert len(plan) >= 2
        assert post.window_overlap(plan) == 18
        assert plan[0][0] == 0 and plan[-1][1] is None
        for j, (a, b) in enumerate(plan):
            end = frames if b is None else b
            assert end - a <= cap, (frames, j, a, b)
            if j:
                # the lead-in is exactly the stretch the previous window ends on
                assert plan[j - 1][1] - a == 18


def test_a_clip_that_fits_one_window_is_never_split():
    assert post.plan_windows(100, PX, budget=127 * PX, overlap=18) == []


def test_an_overlap_the_budget_cannot_hold_falls_back_to_the_partition():
    plan = post.plan_windows(300, PX, budget=30 * PX, overlap=18)
    assert post.window_overlap(plan) == 0
    assert plan == post.plan_windows(300, PX, budget=30 * PX)


def test_the_blend_graph_crossfades_each_seam_and_keeps_every_other_frame():
    graph, lab = post.blend_graph([110, 128, None], 18)
    assert lab == "[vout]"
    assert "[0:v]split=2" in graph and "[1:v]split=3" in graph and "[2:v]split=2" in graph
    # window 0 keeps 0..91, the seam is its last 18 against window 1's first 18
    assert "trim=start_frame=0:end_frame=92" in graph
    assert "trim=start_frame=92:end_frame=110" in graph
    assert "[t0][h1]blend" in graph and "[t1][h2]blend" in graph
    assert "cos(PI*(N+1)/19)" in graph
    assert graph.endswith("[b0][x1][b1][x2][b2]concat=n=5:v=1:a=0[vout]")


def test_windowed_ops_are_exactly_the_appliers_that_split():
    src = open(post.__file__).read()
    splitting = set()
    for op, fn in post.APPLIERS.items():
        start = src.index(f"def {fn.__name__}(")
        nxt = src.find("\ndef ", start + 1)
        if "_windowed(" in src[start:nxt]:
            splitting.add(op)
    assert splitting == set(post.WINDOWED_OPS)


# ---------------------------------------------------------- the cache key ---
def test_the_overlap_re_keys_windowed_chains_only_while_it_is_on(monkeypatch):
    asset, clip = {"b2_key": "blocks/b1.mp4"}, {"in_ms": 0, "out_ms": 4000, "ops": []}
    up_off = render.op_hash(asset, clip, 24, 1920, 1080, {"upscale": True})
    grain_off = render.op_hash(asset, clip, 24, 1920, 1080, {"grain": True})
    monkeypatch.setattr(post, "POST_WINDOW_OVERLAP", 18)
    assert render.op_hash(asset, clip, 24, 1920, 1080, {"upscale": True}) != up_off
    assert render.op_hash(asset, clip, 24, 1920, 1080, {"grain": True}) == grain_off


# ---------------------------------------------------------- the real binary --
needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                  reason="ffmpeg is not installed")
W, H = 160, 96
FS = W * H * 3 // 2


def _frames(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "rawvideo",
                          "-pix_fmt", "yuv420p", "-"], capture_output=True, check=True).stdout
    return [raw[k * FS:(k + 1) * FS] for k in range(len(raw) // FS)]


def _y(fr):
    return statistics.fmean(fr[:W * H:3])


@pytest.fixture
def clip(tmp_path):
    out = str(tmp_path / "clip.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"testsrc2=s={W}x{H}:r=24:d=2.5", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=2.5", "-c:v", "libx264", "-crf", "14",
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out], check=True)
    return out


def _brighten_odd_windows(inp, outp, tag):
    """A stand-in pass: odd windows come back brighter, so a crossfade between
    two windows is visible as a ramp and a misaligned join as a jump."""
    j = int(tag[1:]) if tag else 0
    vf = f"lutyuv=y='min(235,val+{40 if j % 2 else 0})'"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", inp, "-vf", vf,
                    "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p",
                    "-c:a", "copy", outp], check=True)
    return outp


@needs_ffmpeg
def test_the_crossfaded_join_keeps_the_length_the_audio_and_every_frames_place(
        clip, tmp_path, monkeypatch):
    monkeypatch.setattr(post.sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(post, "log", lambda m: None)
    out = str(tmp_path / "out.mp4")
    # 60 frames at a 27-frame budget -> 3 windows of 20 with 6-frame lead-ins
    post._windowed({"id": "j"}, clip, out, _brighten_odd_windows,
                   out_px_per_frame=PX, label="t", budget=27 * PX, overlap=6)
    src, got = _frames(clip), _frames(out)
    assert len(got) == len(src) == 60
    from media import has_audio
    assert has_audio(out)
    lift = [_y(g) - _y(s) for g, s in zip(got, src)]
    # window 0 owns 0..13, window 1's own frames 20..33 are lifted, window 2's
    # own frames 40..59 are not (40 still carries a trace of the seam's encode)
    # The pass lifts by 40 (38.8 once the brightest pixels clip) and the join
    # must hand that back whole: a wider band here hid the join converting the
    # clip's colours, which read 25.6 against a floor of 25 (media.COLOR_TAGS).
    for k in list(range(0, 14)) + list(range(41, 60)):
        assert abs(lift[k]) < 1, (k, lift[k])
    for k in range(20, 34):
        assert lift[k] > 37, (k, lift[k])
    # the two seams ramp — up into window 1, back down out of it — with no step
    up, down = lift[14:20], lift[34:40]
    assert all(b > a for a, b in zip(up, up[1:])), up
    assert all(b < a for a, b in zip(down, down[1:])), down
    assert 0 < up[0] < 15 and 20 < up[-1] < 40, up


@needs_ffmpeg
def test_a_window_that_lost_a_frame_is_butted_rather_than_misblended(
        clip, tmp_path, monkeypatch):
    monkeypatch.setattr(post.sb, "cancel_requested", lambda jid: False)
    logs = []
    monkeypatch.setattr(post, "log", lambda m: logs.append(m))

    def drop_one(inp, outp, tag):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", inp, "-vf",
                        "trim=start_frame=1,setpts=PTS-STARTPTS", "-c:v", "libx264",
                        "-pix_fmt", "yuv420p", "-an", outp], check=True)
        return outp
    out = str(tmp_path / "out.mp4")
    post._windowed({"id": "j"}, clip, out, drop_one, out_px_per_frame=PX,
                   label="t", budget=27 * PX, overlap=6)
    assert any("butting the windows" in m for m in logs), logs
    assert len(_frames(out)) > 0
