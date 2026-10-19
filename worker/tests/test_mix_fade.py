"""Audio clip fades (COSTU-59): the cue sheet places clips carrying a
`{op: "fade"}` op, and neither engine applied one — a fade that exists only in
the data. Twins pinned on one case table; the ffmpeg half measured for real."""
import json
import os
import shutil
import subprocess

import pytest

import mix

CLIP = {"t_start_ms": 1000, "duration_ms": 4000,
        "ops": [{"op": "fade", "in_ms": 1000, "out_ms": 2000}]}
# (timeline ms, expected linear gain) — shared with src/lib/mix.test.ts
CASES = [(999, 0.0), (1000, 0.0), (1500, 0.5), (2000, 1.0), (3000, 1.0),
         (4000, 0.5), (5000, 0.0), (5001, 0.0)]


@pytest.mark.parametrize("ms,want", CASES)
def test_fade_gain_twin_cases(ms, want):
    assert mix.fade_gain_at(CLIP, ms) == pytest.approx(want)


def test_no_fade_is_unity_and_overlong_fades_scale_down():
    assert mix.fade_gain_at({"t_start_ms": 0, "duration_ms": 1000}, 500) == 1.0
    assert mix.clip_fade({"duration_ms": 1000,
                          "ops": [{"op": "fade", "in_ms": 1500, "out_ms": 500}]}) == (750, 250)


def test_filters_are_on_the_clips_own_clock():
    assert mix.fade_filters(CLIP) == ["afade=t=in:st=0:d=1.000",
                                      "afade=t=out:st=2.000:d=2.000"]
    assert mix.fade_filters({"duration_ms": 1000}) == []


def test_the_twin_shares_the_case_table():
    ts = open(os.path.join(os.path.dirname(__file__), "..", "..", "src", "lib",
                           "mix.test.ts")).read()
    assert "FADE_CASES" in ts
    for ms, want in CASES:
        assert f"[{ms}, {want}]" in ts


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_ffmpeg_applies_the_same_ramp(tmp_path):
    src = tmp_path / "tone.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=6:sample_rate=48000", str(src)], check=True)
    out = tmp_path / "faded.wav"
    chain = ",".join(["atrim=start=0:end=4", "asetpts=PTS-STARTPTS",
                      *mix.fade_filters(CLIP), "adelay=1000|1000"])
    subprocess.run(["ffmpeg", "-v", "error", "-i", str(src), "-af", chain,
                    "-ac", "1", "-f", "f32le", str(out)], check=True)
    import array
    a = array.array("f")
    a.frombytes(out.read_bytes())
    sr = 48000

    def rms(ms):
        i = int(ms / 1000 * sr)
        w = a[i - 240:i + 240]
        return (sum(x * x for x in w) / len(w)) ** 0.5

    full = rms(2500)
    for ms, want in [(1500, 0.5), (3000, 1.0), (4000, 0.5)]:
        assert rms(ms) / full == pytest.approx(want, abs=0.03), ms
