"""The vendor's reference envelope, kept where references are staged
(research/maestro2/references-storyboards.md §4.3; `ref_envelope`).

Each audio or video reference 2-15 s, 15 s of each kind together, 9 pictures /
3 videos / 3 audio and 12 files in all. The fallbacks: a short clip is padded
to 2 s with the spine's room tone (its slot keeps the speech length), an audio
total past 15 s is reported, videos share the 15 s by water-filling, and past
12 files the pictures give way from the tail.
"""
import os
import shutil
import subprocess

import pytest

import dialogue_spine
import handlers.blocks as B
import ref_envelope as RE
import resolve as R
from tests.test_wire_refs_video import _vhs, mm  # noqa: F401 — the fixture


# ---------------------------------------------------------------- pure -------
def test_counts_fit_each_kind_and_twelve_files():
    assert RE.fit_counts(8, 0, 2) == (8, 0, 2)
    assert RE.fit_counts(9, 0, 3) == (9, 0, 3)            # exactly 12
    assert RE.fit_counts(9, 1, 3) == (8, 1, 3)            # 13 -> a picture gives way
    assert RE.fit_counts(12, 4, 5) == (6, 3, 3)           # per-kind caps first
    assert RE.fit_counts(0, 0, 0) == (0, 0, 0)


def test_only_a_known_short_clip_is_padded():
    assert RE.short_clips([1880, 1959, 2000, 4500]) == [0, 1]
    assert RE.short_clips([0, None, 3000]) == []           # unmeasured: left alone
    assert RE.combined_ms([1880, 6000, 8000]) == 16000     # the short one counts as 2 s
    assert RE.combined_ms([0, 3000]) == 3000


def test_water_filling_is_the_vendors_arithmetic():
    assert RE.water_fill([2000, 10000, 10000]) == [2000, 6500, 6500]
    assert RE.water_fill([None]) == [15000]
    assert RE.water_fill([None, None, None]) == [5000, 5000, 5000]
    assert RE.water_fill([20000]) == [15000]               # never past one clip's 15 s
    assert sum(RE.water_fill([9000, 9000])) <= RE.COMBINED_MAX_MS


def test_one_video_keeps_the_frame_cap_it_always_had():
    assert RE.video_frame_caps([None]) == [360]
    assert RE.video_frame_caps([None], render_frames=158) == [158]
    assert RE.video_frame_caps([None, None]) == [180, 180]


def test_the_pad_is_the_spines_room_tone():
    assert RE.PAD_AMPLITUDE == dialogue_spine.BED_AMPLITUDE
    assert RE.PAD_LOWPASS_HZ == dialogue_spine.BED_LOWPASS_HZ
    args = RE.pad_args("in.mp3", "out.wav", 1500)
    assert args[args.index("-t") + 1] == "0.550"              # the gap plus a margin
    assert args[-5:] == ["-t", "2.000", "-c:a", "pcm_s16le", "out.wav"]
    assert "concat=n=2:v=0:a=1" in args[args.index("-filter_complex") + 1]


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"),
                    reason="needs the ffmpeg binary")
def test_the_pad_runs_on_the_real_binary(tmp_path):
    src, dst = str(tmp_path / "line.wav"), str(tmp_path / "padded.wav")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "sine=frequency=440:sample_rate=44100:duration=1.2", src], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y"] + RE.pad_args(src, dst, 1200), check=True)
    import media
    info = media.probe(dst)
    assert abs(info["duration_ms"] - RE.MIN_MS) <= 25
    assert info["has_audio"]


# ------------------------------------------------------- resolve backstop ----
def test_wiring_drops_the_last_picture_past_twelve_files(mm):  # noqa: F811
    res = R.resolve("minimax-h3", "r2v", positive="x", negative="", seed=1, width=1280,
                    height=736, length=158, exact_frames=158, mm=mm,
                    ref_images=[f"p{i}.png" for i in range(9)],
                    ref_videos=["prev.mp4"], ref_audios=["a0.wav", "a1.wav", "a2.wav"])
    loads = [n["inputs"]["image"] for n in res["graph"].values()
             if isinstance(n, dict) and n.get("class_type") == "LoadImage"
             and str(n["inputs"].get("image", "")).startswith("p")]
    assert loads == [f"p{i}.png" for i in range(8)]


def test_wiring_splits_the_fifteen_seconds_between_videos(mm):  # noqa: F811
    res = R.resolve("minimax-h3", "r2v", positive="x", negative="", seed=1, width=1280,
                    height=736, length=365, exact_frames=365, mm=mm,
                    ref_videos=[{"name": "a.mp4", "duration_ms": 2000},
                                {"name": "b.mp4", "duration_ms": 10000},
                                {"name": "c.mp4", "duration_ms": 10000}])
    caps = sorted(n["inputs"]["frame_load_cap"] for n in res["graph"].values()
                  if isinstance(n, dict) and n.get("class_type") == "VHS_LoadVideo")
    assert caps == [48, 156, 156]                     # 2 s, 6.5 s, 6.5 s at 24 fps


# ------------------------------------------------------ the staging side -----
def _stub_media(monkeypatch, durs, ran):
    monkeypatch.setattr(B.media, "probe",
                        lambda path: {"duration_ms": durs[os.path.basename(path)]})
    monkeypatch.setattr(B.media, "run_ff", lambda args, label="": ran.append(args))


def test_a_short_line_clip_is_padded_and_its_slot_is_untouched(monkeypatch):
    ran = []
    _stub_media(monkeypatch, {"neon_line_J_0.mp3": 1880, "neon_line_J_1.mp3": 4000}, ran)
    pics, slots = ["r0.png"], [{"slot": 1, "kind": "character"}]
    names = ["neon_line_J_0.mp3", "neon_line_J_1.mp3"]
    p, s, v = B._fit_ref_envelope(pics, slots, [], names, "J")
    assert v == ["neon_refpad_J_0.wav", "neon_line_J_1.mp3"]
    assert (p, s) == (pics, slots)
    assert len(ran) == 1 and ran[0][-1].endswith("neon_refpad_J_0.wav")


def test_thirteen_files_lose_the_last_picture_and_its_slot(monkeypatch):
    _stub_media(monkeypatch, {f"a{i}.wav": 3000 for i in range(3)}, [])
    pics = [f"r{i}.png" for i in range(9)]
    slots = [{"slot": i + 1} for i in range(9)]
    p, s, _v = B._fit_ref_envelope(pics, slots, ["prev.mp4"],
                                   ["a0.wav", "a1.wav", "a2.wav"], "J")
    assert p == pics[:8] and s == slots[:8]


def test_a_long_audio_set_is_reported_not_cut(monkeypatch):
    logs = []
    monkeypatch.setattr(B, "log", lambda m: logs.append(m))
    _stub_media(monkeypatch, {"a0.wav": 7000, "a1.wav": 6000, "a2.wav": 5000}, [])
    _p, _s, v = B._fit_ref_envelope([], [], [], ["a0.wav", "a1.wav", "a2.wav"], "J")
    assert v == ["a0.wav", "a1.wav", "a2.wav"]
    assert any("18000ms together" in m for m in logs)


def test_the_master_pass_applies_it_on_h3_r2v_behind_its_flag():
    import ast
    import pathlib
    src = (pathlib.Path(B.__file__).read_text())
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    i_video = body.index("video_names, video_ref_slots = [], []")
    i_fit = body.index("_fit_ref_envelope(")
    i_compile = body.index("compiled = PC.compile_block(")
    assert i_video < i_fit < i_compile
    assert 'params.get("ref_envelope", True) is not False' in body
    assert "ref_envelope" in B._BLOCK_FLAGS
