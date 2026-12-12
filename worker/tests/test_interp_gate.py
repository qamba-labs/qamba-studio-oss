"""The interpolation gate: no frame synthesized across a hard cut or a duplicate.

Interpolating across a cut makes a ghost frame that is half of each shot, and
an H3 take routinely holds hard cuts inside one clip. What is pinned here:
which pairs are gated (the thresholds were MEASURED on real takes and the
reference numbers failed both ways — see post.INTERP_CUT_SSIM), where their
in-betweens sit in core's FrameInterpolate layout, and — against the real
binary — that the hold replaces exactly those frames with the pair's own left
frame and leaves the clip's length alone.
"""
import os
import shutil
import statistics
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import media  # noqa: E402
from handlers import post  # noqa: E402
from handlers import render  # noqa: E402

@pytest.fixture(autouse=True)
def _keys_as_they_were(monkeypatch):
    """These pin keys against the ones written before each feature. A newer
    ffmpeg adds its own (media.ffmpeg_converts_unlabelled), so the machine
    running them must not decide the answer."""
    monkeypatch.setattr(render.media, "ffmpeg_converts_unlabelled", lambda: False)


# ------------------------------------------------------------- the choice ----
def test_a_cut_and_a_duplicate_are_held_and_motion_is_not():
    pairs = [(0.97, 38.0),    # motion
             (0.41, 18.0),    # hard cut
             (0.99, 61.0),    # duplicate
             (0.93, 44.0)]    # motion
    ranges, cuts, dups = post.interp_holds(pairs, 2)
    assert ranges == [(3, 3), (5, 5)]
    assert (cuts, dups) == (1, 1)


def test_the_in_betweens_follow_the_nodes_layout_at_any_multiplier():
    """Source frame k lands at output k*m; pair i's synthesized frames are
    i*m+1 .. i*m+m-1. A range one frame off freezes a SOURCE frame instead."""
    ranges, _, _ = post.interp_holds([(0.9, 30.0), (0.1, 10.0)], 3)
    assert ranges == [(4, 5)]
    ranges, _, _ = post.interp_holds([(0.1, 10.0)], 4)
    assert ranges == [(1, 3)]


def test_nothing_is_held_when_nothing_is_synthesized():
    assert post.interp_holds([(0.1, 10.0)], 1) == ([], 0, 0)
    assert post.interp_holds([], 2) == ([], 0, 0)


def test_the_measured_thresholds_are_the_defaults():
    """Not the reference studio's 0.2 / 0.996 — on this studio's takes 0.2 let
    16 of 21 real cuts through and 0.996 would have held most motion pairs."""
    assert post.INTERP_CUT_SSIM == 0.6
    assert post.INTERP_DUP_PSNR == 50.0
    # A pair at the reference studio's duplicate threshold is ordinary motion
    # here, and must NOT be held on the thumbnail score alone.
    assert post.interp_holds([(0.997, 42.0)], 2) == ([], 0, 0)


def test_the_hold_is_a_select_and_a_refill_on_the_streams_own_grid():
    vf = post.hold_filter([(3, 3), (5, 7)], "48/1")
    assert vf == "select='not(between(n,3,3)+between(n,5,7))',fps=fps=48/1"


def test_interpolated_clips_are_re_keyed_and_others_are_not():
    asset = {"b2_key": "blocks/b1.mp4"}
    clip = {"in_ms": 0, "out_ms": 4000, "ops": []}
    assert render.POST_OP_VERSIONS["interpolate"] == 2
    a = render.op_hash(asset, clip, 30, 1920, 1080, {"interpolate": True})
    b = render.op_hash(asset, clip, 30, 1920, 1080, {"upscale": True})
    import hashlib
    import json
    legacy = {"b2": "blocks/b1.mp4", "in": 0, "out": 4000, "ops": [], "fps": 30,
              "w": 1920, "h": 1080, "pipe": 2}
    assert a != hashlib.sha1(json.dumps({**legacy, "post": ["interpolate"]},
                                        sort_keys=True).encode()).hexdigest()
    assert b == hashlib.sha1(json.dumps({**legacy, "post": ["upscale"]},
                                        sort_keys=True).encode()).hexdigest()


# ---------------------------------------------------------- the real binary --
needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                  reason="ffmpeg is not installed")
W, H = 320, 180
FS = W * H * 3 // 2


def _run(args):
    subprocess.run(["ffmpeg", "-v", "error", "-y"] + args, check=True)


def _frames(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "rawvideo",
                          "-pix_fmt", "yuv420p", "-"], capture_output=True, check=True).stdout
    return [raw[k * FS:(k + 1) * FS] for k in range(len(raw) // FS)]


def _mean_y(fr):
    return statistics.fmean(fr[:W * H:7])


@pytest.fixture
def source(tmp_path):
    """12 frames of one moving pattern, its last frame repeated once (a
    duplicate), then a hard cut to a different pattern for 12 frames."""
    out = str(tmp_path / "src.mp4")
    _run(["-f", "lavfi", "-i", f"testsrc2=s={W}x{H}:r=24",
          "-f", "lavfi", "-i", f"testsrc=s={W}x{H}:r=24",
          "-filter_complex",
          "[0:v]trim=end_frame=12,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=1[a];"
          "[1:v]trim=start_frame=30:end_frame=42,setpts=PTS-STARTPTS[b];"
          "[a][b]concat=n=2:v=1[v]",
          "-map", "[v]", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p",
          "-r", "24", out])
    return out


@needs_ffmpeg
def test_the_scores_find_the_cut_and_the_duplicate_and_nothing_else(source):
    pairs = media.pair_similarity(source)
    # 25 frames, 24 pairs. The first version of the parser read 23: SSIM goes
    # NEGATIVE across this cut, and a pattern without the minus sign dropped
    # exactly the pair the gate exists for — which then also shifted every
    # later index and failed the frame-count check downstream.
    assert len(pairs) == 24
    assert min(s for s, _ in pairs) < 0.6
    ranges, cuts, dups = post.interp_holds(pairs, 2)
    assert (cuts, dups) == (1, 1), pairs
    # frame 11 -> 12 is the repeat, 12 -> 13 the cut
    assert ranges == [(23, 23), (25, 25)]


def _fake_interpolated(src, dst, m, mark_y=235):
    """What core's FrameInterpolate would emit, with every synthesized frame a
    flat MARK frame so a held one can be told from a synthesized one."""
    frames = _frames(src)
    mark = bytes([mark_y]) * (W * H) + bytes([128]) * (W * H // 2)
    out = bytearray()
    for i, fr in enumerate(frames):
        out += fr
        if i < len(frames) - 1:
            out += mark * (m - 1)
    p = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo",
                        "-pix_fmt", "yuv420p", "-s", f"{W}x{H}", "-framerate", str(24 * m),
                        "-i", "-", "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p",
                        dst], input=bytes(out), check=True)
    assert p.returncode == 0
    return frames


@needs_ffmpeg
@pytest.mark.parametrize("m", [2, 3])
def test_the_hold_replaces_exactly_the_gated_in_betweens(source, tmp_path, m):
    raw = str(tmp_path / f"interp{m}.mp4")
    src_frames = _fake_interpolated(source, raw, m)
    ranges, _, _ = post.interp_holds(media.pair_similarity(source), m)
    facts = media.video_stream_facts(raw)
    assert facts["frames"] == (len(src_frames) - 1) * m + 1
    out = str(tmp_path / f"held{m}.mp4")
    media.transcode_chain(raw, out, pre_vf=post.hold_filter(ranges, facts["rate"]))
    got = _frames(out)
    assert len(got) == facts["frames"], "the hold must not change the clip's length"
    held = {k for a, b in ranges for k in range(a, b + 1)}
    for k, fr in enumerate(got):
        i, r = divmod(k, m)
        if r == 0:
            assert abs(_mean_y(fr) - _mean_y(src_frames[i])) < 4, k
        elif k in held:
            # held on the pair's LEFT source frame, never the synthesized mark
            assert abs(_mean_y(fr) - _mean_y(src_frames[i])) < 4, k
            assert abs(_mean_y(fr) - 235) > 20, k
        else:
            assert abs(_mean_y(fr) - 235) < 4, k


@needs_ffmpeg
def test_the_applier_holds_the_cut_end_to_end(source, tmp_path, monkeypatch):
    """apply_interpolate with the ComfyUI round trip stubbed: the scoring, the
    count check and the held encode are all the real code."""
    raw_src = str(tmp_path / "comfy_out.mp4")
    src_frames = _fake_interpolated(source, raw_src, 2)
    monkeypatch.setattr(post, "_require_nodes", lambda *a: None)
    monkeypatch.setattr(post, "_stage_for_comfy", lambda *a: "staged.mp4")
    monkeypatch.setattr(post, "_unstage", lambda name: None)
    monkeypatch.setattr(post, "_run_graph", lambda job, g: {"9": {}})
    monkeypatch.setattr(post.comfy, "fetch_output",
                        lambda outputs, ids, dst: shutil.copy(raw_src, dst))
    monkeypatch.setattr(post.sb, "cancel_requested", lambda jid: False)
    logs = []
    monkeypatch.setattr(post, "log", lambda m: logs.append(m))
    out = str(tmp_path / "applied.mp4")
    post.apply_interpolate({"id": "j1"}, source, out, multiplier=2, src_fps=24)
    got = _frames(out)
    assert len(got) == (len(src_frames) - 1) * 2 + 1
    assert abs(_mean_y(got[23]) - _mean_y(src_frames[11])) < 4
    assert abs(_mean_y(got[25]) - _mean_y(src_frames[12])) < 4
    assert abs(_mean_y(got[1]) - 235) < 4, "an ordinary pair keeps its synthesized frame"
    assert any("1 cut(s), 1 duplicate(s)" in m for m in logs), logs


@needs_ffmpeg
def test_a_frame_count_it_cannot_explain_skips_the_gate(source, tmp_path, monkeypatch):
    """Holding by index on a stream whose layout is not the one scored would
    freeze the wrong frames. It says so and delivers the ungated output."""
    raw_src = str(tmp_path / "comfy_short.mp4")
    _run(["-i", source, "-r", "48", "-frames:v", "20", "-c:v", "libx264",
          "-pix_fmt", "yuv420p", raw_src])
    monkeypatch.setattr(post, "_require_nodes", lambda *a: None)
    monkeypatch.setattr(post, "_stage_for_comfy", lambda *a: "staged.mp4")
    monkeypatch.setattr(post, "_unstage", lambda name: None)
    monkeypatch.setattr(post, "_run_graph", lambda job, g: {"9": {}})
    monkeypatch.setattr(post.comfy, "fetch_output",
                        lambda outputs, ids, dst: shutil.copy(raw_src, dst))
    monkeypatch.setattr(post.sb, "cancel_requested", lambda jid: False)
    logs = []
    monkeypatch.setattr(post, "log", lambda m: logs.append(m))
    out = str(tmp_path / "applied.mp4")
    post.apply_interpolate({"id": "j1"}, source, out, multiplier=2, src_fps=24)
    assert len(_frames(out)) == 20
    assert any("gate skipped" in m for m in logs), logs
