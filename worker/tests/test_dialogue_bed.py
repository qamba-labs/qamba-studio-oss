"""The effects bed under locked dialogue (dialogue_bed.py).

Three claims are pinned. It only ever touches a take that ships its recording
1:1. It never lays an UNSTRIPPED picture-watching bed under dialogue (a missing
Demucs skips the bed before any GPU time is spent). And it fails open — every
failure publishes the take as rendered with the reason on it. The real-ffmpeg
tests check the mix itself: the bed lands BELOW_SPEECH_LU under the speech, dips
DUCK_DB under each line, and the take keeps its picture and its length."""
import os
import pathlib
import shutil
import subprocess

import pytest

import dialogue_bed as DB

WORKER = pathlib.Path(__file__).resolve().parents[1]
HAVE_FF = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None
JID = "8f2c1a90-0000-4000-8000-00000000beef"
BED = {"dialogue_bed": "mmaudio"}


# ------------------------------------------------------------------- pure ---
def test_only_a_take_that_ships_its_recording_gets_a_bed():
    assert DB.wanted(BED, True)
    assert not DB.wanted(BED, False)           # reference / track path: own room
    assert not DB.wanted({}, True)             # the plain lock
    assert not DB.wanted({"dialogue_bed": "off"}, True)
    assert DB.wanted({"dialogue_bed": " MMAudio "}, True)


def test_the_prompt_is_the_writers_own_effects_notes():
    beats = [{"sfx": "The ladle clinks against the pot"}, {"sfx": ""},
             {"sfx": "the ladle clinks against the pot"}, {"sfx": "Rain on the awning."}]
    assert DB.prompt_for(beats) == "The ladle clinks against the pot. Rain on the awning."
    # no beat names a sound: the location's own sound
    assert DB.prompt_for([{"sfx": None}], "wind through rigging") == "wind through rigging"
    assert DB.prompt_for([], "") == ""
    long = [{"sfx": "A" * 30 + f" sentence {i}."} for i in range(20)]
    p = DB.prompt_for(long)
    assert len(p) <= DB.PROMPT_MAX and p.endswith(".")


def test_spine_placements_become_seconds_on_the_takes_clock():
    lines = [{"t0_ms": 2100, "t1_ms": 2840}, {"t0_ms": -50, "t1_ms": 400},
             {"t0_ms": 900, "t1_ms": 900}, {"t0_ms": None, "t1_ms": 5}]
    assert DB.seconds_lines(lines) == [{"t0": 2.1, "t1": 2.84}, {"t0": 0.0, "t1": 0.4}]


def test_the_gate_is_the_effects_tests_trapezoid():
    assert DB.gate_expr([]) is None
    g = DB.gate_expr([{"t0": 2.1, "t1": 2.84}])
    assert g == "min(1,max(0,min((t-1.950)/0.15,(2.990-t)/0.15)))"
    assert DB.gate_expr([{"t0": 1, "t1": 2}, {"t0": 3, "t1": 4}]).count("min(1,max(0") == 2


def test_the_bed_is_seated_ten_lu_under_the_speech_and_declines_blind():
    # eval/sfx b16: speech -20.2, stripped MMAudio bed -40.9 -> +10.7 dB
    assert DB.bed_gain_db(-20.2, -40.9) == 10.7
    assert DB.bed_gain_db(-20.0, -18.0) == -12.0
    assert DB.bed_gain_db(None, -30) is None          # speech unmeasurable
    assert DB.bed_gain_db(-70.0, -30) is None
    assert DB.bed_gain_db(-20, None) is None          # bed unmeasurable
    assert DB.bed_gain_db(-20, -65) is None           # bed silent once stripped
    assert DB.bed_gain_db(-20, -58) == DB.GAIN_MAX_DB  # nearly empty: clamped
    assert DB.bed_gain_db(-10, 25) == DB.GAIN_MIN_DB


def test_the_filter_is_the_measured_mix():
    f = DB.mix_filter(10.7, [{"t0": 2.1, "t1": 2.84}])
    assert "amix=inputs=2:normalize=0:duration=first" in f
    assert "alimiter=limit=0.891:attack=5:release=50" in f
    assert "volume='3.427678*(1-(1-0.6310)*min(1," in f and ":eval=frame" in f
    assert f.startswith("[1:a]aresample=48000,")        # the bed is input 1
    plain = DB.mix_filter(-3.0, [])
    assert "volume=0.707946," in plain and "eval=frame" not in plain
    # the limiter's lookahead is taken back off the head, always; the length is
    # bounded to the picture only when the caller knows it
    assert f.endswith(",atrim=start=0.005000,asetpts=PTS-STARTPTS[a]")
    bounded = DB.mix_filter(10.7, [{"t0": 2.1, "t1": 2.84}], picture_s=8.583333)
    assert bounded.endswith(",asetpts=PTS-STARTPTS,apad,atrim=end=8.583333[a]")
    # no latency switch: ffmpeg 4.4.2 (the pod's) has no such option
    assert "latency" not in bounded


# ------------------------------------------------------------ fail open ---
def _never(*a, **k):
    raise AssertionError("must not be called")


def test_no_bed_asked_for_is_the_take_untouched():
    r = DB.apply("take.mp4", params={}, delivered_locked=True, lines=[], beats=[], jid=JID,
                 render_fn=_never, devoice_fn=_never)
    assert r == {"path": "take.mp4", "meta": None, "bed": None, "temps": []}


def test_no_demucs_skips_BEFORE_the_render_and_names_the_fix(monkeypatch):
    monkeypatch.setattr(DB, "demucs_python", lambda: None)
    monkeypatch.delenv("MODEL_TIER", raising=False)
    said = []
    r = DB.apply("take.mp4", params=BED, delivered_locked=True, lines=[], beats=[],
                 jid=JID, render_fn=_never, log=said.append)
    assert r["path"] == "take.mp4" and r["bed"] is None
    assert "install_demucs.sh" in r["meta"]["skipped"] and said
    monkeypatch.setenv("MODEL_TIER", "desktop")
    r = DB.apply("take.mp4", params=BED, delivered_locked=True, lines=[], beats=[],
                 jid=JID, render_fn=_never, log=said.append)
    assert "this machine" in r["meta"]["skipped"]
    assert "install_demucs.sh" not in r["meta"]["skipped"]


def test_a_failed_render_publishes_the_take_as_rendered(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("MMAudio nodes are not installed on this pod")
    r = DB.apply("take.mp4", params=BED, delivered_locked=True, lines=[], beats=[],
                 jid=JID, render_fn=boom, devoice_fn=_never, log=lambda m: None)
    assert r["path"] == "take.mp4"
    assert r["meta"]["skipped"].startswith("RuntimeError: MMAudio nodes")


def test_a_cancel_is_not_a_failed_bed():
    def cancel(*a, **k):
        raise InterruptedError("ffmpeg canceled")

    class Canceled(Exception):
        pass

    def comfy_cancel(*a, **k):
        raise Canceled("job canceled")
    for fn in (cancel, comfy_cancel):
        with pytest.raises((InterruptedError, Canceled)):
            DB.apply("take.mp4", params=BED, delivered_locked=True, lines=[], beats=[],
                     jid=JID, render_fn=fn, devoice_fn=_never, log=lambda m: None)


def test_devoice_refuses_by_name_without_a_venv(monkeypatch):
    monkeypatch.setattr(DB, "demucs_python", lambda: None)
    with pytest.raises(RuntimeError, match="Demucs"):
        DB.devoice("in.mp3", "out.wav")


def test_demucs_python_is_the_env_var_or_the_install_scripts_venv(monkeypatch, tmp_path):
    py = tmp_path / "python"
    py.write_text("#!/bin/sh\n")
    py.chmod(0o755)
    monkeypatch.setenv("DEMUCS_PYTHON", str(py))
    assert DB.demucs_python() == str(py)
    monkeypatch.setenv("DEMUCS_PYTHON", str(tmp_path / "missing"))
    assert DB.demucs_python() is None
    monkeypatch.delenv("DEMUCS_PYTHON")
    assert DB.DEFAULT_DEMUCS_PYTHON == "/data/venvs/demucs/bin/python"


# -------------------------------------------------------- the master pass ---
def test_the_master_pass_beds_the_TRIMMED_take_and_publishes_what_comes_back():
    src = (WORKER / "handlers" / "blocks.py").read_text()
    fn = src.split("\ndef handle_master_pass(")[1].split("\ndef ")[0]
    at_trim = fn.index('media.run_ff(args + [trimmed], "trim"')
    at_bed = fn.index("bed = DB.apply(")
    at_upload = fn.index("media.b2_put(trimmed, take_key")
    assert at_trim < at_bed < at_upload
    assert 'pre_bed, trimmed = trimmed, bed["path"]' in fn
    # only a take that ships the recording, on a dialogue lock
    assert "_locked_dlg = bool(audio_name) and" in fn
    # what the bed did, or why it was skipped, is on the take
    assert '**({"dialogue_bed": bed_meta} if bed_meta else {})' in fn
    # and nothing is left in /tmp
    assert '*bed["temps"]' in fn and "pre_bed" in fn.split("sb.job_done(jid, output_asset_id=take_asset")[1]


# ------------------------------------------------------------ real ffmpeg ---
def _ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True)


def _pcm(path, sr=48000):
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-ac", "1", "-ar",
                          str(sr), "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


def _rms_db(x, sr, a, b):
    import numpy as np
    seg = x[int(a * sr):int(b * sr)]
    return 20 * np.log10(np.sqrt(np.mean(seg.astype(np.float64) ** 2)) + 1e-12)


@pytest.mark.skipif(not HAVE_FF, reason="needs ffmpeg")
def test_the_mix_dips_the_bed_under_a_line_and_keeps_the_picture(tmp_path):
    pytest.importorskip("numpy")
    take = str(tmp_path / "take.mp4")
    bed = str(tmp_path / "bed.wav")
    out = str(tmp_path / "out.mp4")
    # A silent-audio take (so the output is the bed alone) and a steady bed.
    _ff("-f", "lavfi", "-i", "color=c=gray:s=64x36:r=24:d=6", "-f", "lavfi",
        "-i", "anullsrc=r=48000:cl=stereo", "-t", "6", "-c:v", "libx264", "-pix_fmt",
        "yuv420p", "-c:a", "aac", "-shortest", take)
    _ff("-f", "lavfi", "-i", "sine=f=220:r=44100:d=6", "-af", "volume=0.25", bed)
    DB.mix(take, bed, out, [{"t0": 2.0, "t1": 3.5}], 0.0)
    x = _pcm(out)
    away, under = _rms_db(x, 48000, 0.5, 1.5), _rms_db(x, 48000, 2.4, 3.1)
    assert abs((away - under) - DB.DUCK_DB) < 0.6, (away, under)
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                            "stream=codec_type,codec_name,width,height", "-of", "csv=p=0", out],
                           capture_output=True, text=True).stdout
    rows = [r.split(",") for r in probe.split()]
    assert ["h264", "video", "64", "36"] in rows, probe   # the picture, copied
    assert any(r[:2] == ["aac", "audio"] for r in rows), probe
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                "-of", "csv=p=0", out], capture_output=True, text=True).stdout)
    assert abs(dur - 6.0) < 0.1


def _stream_s(path, sel):
    return float(subprocess.run(["ffprobe", "-v", "error", "-select_streams", sel,
                                 "-show_entries", "stream=duration", "-of", "csv=p=0", path],
                                capture_output=True, text=True, check=True).stdout.split()[0])


@pytest.mark.skipif(not HAVE_FF, reason="needs ffmpeg")
def test_the_mix_ends_on_the_picture_and_keeps_the_words_in_place(tmp_path):
    """Measured on a real locked take before this was fixed: the words came out
    4.98 ms late (alimiter's lookahead) and the track 25 ms past the picture
    (the limiter's flush plus the AAC encoder's last frame). An assembled cut
    joins each take at its CONTAINER end, so every bedded block would have
    pushed the next one late. Here the take's audio is deliberately SHORTER
    than its picture too, the other way a take can disagree with itself."""
    np = pytest.importorskip("numpy")
    take = str(tmp_path / "take.mp4")
    bed = str(tmp_path / "bed.wav")
    out = str(tmp_path / "out.mp4")
    # noise bursts, not tones: a tone correlates with itself one period over
    _ff("-f", "lavfi", "-t", "6", "-i", "color=c=gray:s=64x36:r=24",
        "-f", "lavfi", "-t", "5.97", "-i", "anoisesrc=c=white:r=48000:a=0.3",
        "-filter_complex",
        "[1:a]volume='between(t,1,1.4)+between(t,2.2,2.5)+between(t,3.1,3.8)':eval=frame[a]",
        "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", take)
    _ff("-f", "lavfi", "-i", "anoisesrc=c=pink:r=44100:a=0.02:d=6.2", bed)
    DB.mix(take, bed, out, [{"t0": 1.0, "t1": 1.4}, {"t0": 3.1, "t1": 3.8}], -6.0)

    v, a = _stream_s(out, "v:0"), _stream_s(out, "a:0")
    assert v == pytest.approx(_stream_s(take, "v:0"), abs=1e-4)   # picture untouched
    assert abs(a - v) <= 0.002, (a, v)                            # the track ends with it

    sr = 48000
    x, y = _pcm(take, sr), _pcm(out, sr)
    lo, hi = int(0.8 * sr), int(3.9 * sr)
    seg = x[lo:hi].astype(np.float64)
    best = max(range(-480, 481),
               key=lambda k: float(np.dot(seg, y[lo + k:hi + k].astype(np.float64))))
    assert abs(best) <= 24, f"the words moved {best / sr * 1000:+.2f} ms"   # <= 0.5 ms


@pytest.mark.skipif(not HAVE_FF, reason="needs ffmpeg")
def test_apply_seats_the_bed_ten_lu_under_the_speech(tmp_path, monkeypatch):
    """End to end with the ComfyUI render and Demucs stubbed: a take whose
    'speech' is two tone bursts over a -45 dB room, and a steady bed. Away from
    the lines the output is the bed at (speech - 10 LU)."""
    np = pytest.importorskip("numpy")
    take = str(tmp_path / "take.mp4")
    bed = str(tmp_path / "raw_bed.wav")
    _ff("-f", "lavfi", "-i", "color=c=gray:s=64x36:r=24:d=6",
        "-f", "lavfi", "-i", "sine=f=300:r=48000:d=6",
        "-filter_complex", "[1:a]volume='0.2*(between(t,1,2.5)+between(t,3.5,5))':eval=frame[a]",
        "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
        "-shortest", take)
    _ff("-f", "lavfi", "-i", "anoisesrc=c=pink:r=44100:a=0.05:d=6", bed)
    monkeypatch.setattr(DB.tempfile, "gettempdir", lambda: str(tmp_path))
    r = DB.apply(take, params=BED, delivered_locked=True,
                 lines=[{"t0_ms": 1000, "t1_ms": 2500}, {"t0_ms": 3500, "t1_ms": 5000}],
                 beats=[{"sfx": "a hum"}], seed=7, jid=JID,
                 render_fn=lambda t, **k: bed,
                 devoice_fn=lambda src, dst: shutil.copyfile(src, dst),
                 log=lambda m: None)
    m = r["meta"]
    assert "skipped" not in m, m
    assert r["path"] != take and os.path.exists(r["path"]) and r["bed"]
    assert m["prompt"] == "a hum." and m["stripped"] and m["lines"] == 2
    assert m["gain_db"] == pytest.approx(m["speech_lufs"] - 10 - m["bed_lufs"], abs=0.11)
    # the bed alone, away from the lines, sits ~10 LU under the speech: compare
    # RMS rather than LUFS on a short window (both are pink/tone, close enough)
    x, sr = _pcm(r["path"]), 48000
    speech = _rms_db(x, sr, 1.3, 2.2)
    room = _rms_db(x, sr, 5.4, 5.9)
    assert 6.0 < speech - room < 16.0, (speech, room)
