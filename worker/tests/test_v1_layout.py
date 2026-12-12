"""V1 on the timeline clock (research/maestro2/editor-llm-lora-perf.md ED-1 stage A).

The render joined V1's clips end to end, so a gap collapsed and every later
shot slid earlier against the audio lanes (placed at absolute times). A gap is
a black piece now, and an overlap follows the preview's rule: the earlier clip
plays out, the later one enters where it ends with its head trimmed.
"""
import shutil
import subprocess

import pytest

from handlers.render import _black_piece, _concat_exact, _head_trim, v1_layout


def clip(cid, t, dur, **kw):
    return {"id": cid, "t_start_ms": t, "duration_ms": dur, "in_ms": kw.pop("in_ms", 0), **kw}


def test_a_packed_lane_is_unchanged():
    cs = [clip("a", 0, 1000), clip("b", 1000, 500)]
    lay = v1_layout(cs, [1000, 500])
    assert [e.get("clip", {}).get("id") for e in lay] == ["a", "b"]
    assert all("gap" not in e for e in lay)


def test_gaps_become_pieces_including_a_leading_one():
    cs = [clip("a", 400, 1000), clip("b", 2400, 500)]
    lay = v1_layout(cs, [1000, 500])
    assert lay[0] == {"gap": 400}
    assert lay[1]["clip"]["id"] == "a"
    assert lay[2] == {"gap": 1000}
    assert lay[3]["clip"]["id"] == "b"
    # every piece lands at its own timeline time
    t, starts = 0, {}
    for e in lay:
        if "clip" in e:
            starts[e["clip"]["id"]] = t
        t += e.get("gap", 0) + e.get("ms", 0)
    assert starts == {"a": 400, "b": 2400}


def test_an_overlap_trims_the_later_clips_head_as_the_preview_shows_it():
    cs = [clip("a", 0, 1000), clip("b", 700, 1000, in_ms=200)]
    lay = v1_layout(cs, [1000, 1000])
    b = lay[1]
    assert b["ms"] == 700 and b["clip"]["duration_ms"] == 700
    assert b["clip"]["in_ms"] == 500 and b["clip"]["t_start_ms"] == 1000


def test_a_head_trim_reads_the_speed():
    c = clip("b", 700, 1000, in_ms=0, ops=[{"op": "speed", "rate": 2}])
    cut = _head_trim(c, 300)
    assert cut["in_ms"] == 600 and cut["duration_ms"] == 700


def test_a_reversed_or_frozen_clip_plays_whole_and_late():
    for op in ({"op": "reverse"}, {"op": "freeze", "at_ms": 100, "dur_ms": 200}):
        cs = [clip("a", 0, 1000), clip("b", 700, 1000, ops=[op])]
        lay = v1_layout(cs, [1000, 1000])
        assert lay[1]["late"] == 300 and lay[1]["ms"] == 1000


def test_a_wholly_covered_clip_is_not_rendered():
    cs = [clip("a", 0, 2000), clip("b", 500, 1000), clip("c", 2000, 500)]
    lay = v1_layout(cs, [2000, 1000, 500])
    assert lay[1] == {"hidden": cs[1], "i": 1}
    assert lay[2]["clip"]["id"] == "c"


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_a_gap_renders_black_and_the_next_shot_keeps_its_time(tmp_path):
    tl = {"width": 320, "height": 180, "fps": 24}

    def solid(path, color, ms):
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i",
                        f"color=c={color}:s=320x180:r=24", "-f", "lavfi", "-i",
                        "anullsrc=r=48000:cl=stereo", "-t", f"{ms / 1000:.3f}",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        "-ar", "48000", str(path)], check=True)
    a, b = tmp_path / "a.mp4", tmp_path / "b.mp4"
    solid(a, "red", 1000)
    solid(b, "blue", 1000)
    import os
    import uuid
    # `_black_piece` writes /tmp/<job id>_gap0.mp4, and /tmp is shared with the
    # CI runner's account on the Mac: a fixed id left a file the other account
    # could not overwrite, and the open-source sync failed on it.
    jid = f"t{uuid.uuid4().hex[:10]}"
    cwd = os.getcwd()
    os.chdir(tmp_path)
    try:
        gap = _black_piece(jid, 1000, tl, "gap0")
        out = str(tmp_path / "v.mp4")
        _concat_exact(jid, [(str(a), 1000), (gap, 1000), (str(b), 1000)], out)
        os.remove(gap)
    finally:
        os.chdir(cwd)

    def rgb(t):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", out, "-frames:v", "1",
                              "-vf", "scale=4:4", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                             capture_output=True, check=True).stdout
        return raw[0], raw[1], raw[2]
    assert rgb(0.5)[0] > 150
    assert max(rgb(1.5)) < 40, rgb(1.5)
    r, g, bl = rgb(2.5)
    assert bl > 150 and r < 80
