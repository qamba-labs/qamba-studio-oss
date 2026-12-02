"""Open-H3-Regenerate-2K as the post chain's `h3_regen` pass.

The model regenerates EXACTLY 124 frames at 24 fps and refuses fewer than 113
real ones, so how a clip is cut into windows decides whether a render works at
all: a short tail handed over on its own is a 400 from the model minutes into
the pass, after every earlier window's GPU time is spent.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest

os.environ.setdefault("SUPABASE_URL", "https://example.invalid")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test")
from handlers import post as P
import post_chain as pc


def covered(n, wins):
    frames = []
    for start, length, keep_from in wins:
        frames += list(range(start + keep_from, start + length))
    return frames


@pytest.mark.parametrize("n", [1, 60, 112, 113, 124, 125, 200, 236, 237, 248, 249, 360])
def test_windows_cover_every_frame_exactly_once_and_each_is_legal(n):
    wins = P.regen_windows(n)
    assert covered(n, wins) == list(range(n))
    for start, length, keep_from in wins:
        assert length <= P.REGEN_FRAMES
        if n > P.REGEN_FRAMES:
            # every window the model sees is one it accepts on its own
            assert length >= P.REGEN_MIN_FRAMES


def test_a_short_tail_is_retaken_from_the_end_not_sent_alone():
    wins = P.regen_windows(200)   # 124 + a 76-frame tail
    assert wins[-1] == (200 - 124, 124, 124 - 76)


@pytest.mark.parametrize("cap_h,want", [(None, "1080p"), (720, "1080p"), (1080, "1080p"),
                                        (1440, "2k"), (2160, "4k")])
def test_the_output_size_is_the_smallest_the_delivery_keeps(cap_h, want):
    assert P.regen_resolution(cap_h) == want


def test_it_is_a_source_pass_on_the_gpu_lane_that_excludes_the_upscale():
    assert pc.POST_STAGE["h3_regen"] == "source"
    assert "h3_regen" in pc.GPU_OPS and "h3_regen" in pc.RESTORE_OPS
    assert pc.chain_conflict({"h3_regen": True, "upscale": True})
    assert pc.chain_conflict({"h3_regen": True, "interpolate": True}) is None
    assert P.APPLIERS["h3_regen"] is P.apply_h3_regen


def test_a_box_without_the_install_says_so_before_any_work(monkeypatch, tmp_path):
    monkeypatch.setattr(P, "REGEN_ROOT", str(tmp_path / "absent"))
    with pytest.raises(RuntimeError, match="install_regen2k"):
        P.apply_h3_regen({"id": "j"}, "in.mp4", str(tmp_path / "out.mp4"))
