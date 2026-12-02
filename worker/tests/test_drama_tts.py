"""Fish Audio Drama 3: clones and cast voices, never a casting engine.

What a wrong wiring gets silently wrong: a plan that falls back to Drama to
CAST a character dies on its first `design` call minutes into planning; a
reference with no transcript is cloned badly or refused by the server after
the GPU has loaded 37 GB; and an exchange mixing engines at two sample rates
puts every line after the first at the wrong timestamp.
"""
import io
import json
import os
import sys
import wave

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest

import drama_tts as DT
import voice_engines as ENG


def test_drama_is_parked_with_the_others_but_never_casts(monkeypatch):
    assert "drama" in ENG.ENGINES
    assert ENG.can_design("drama") is False
    assert ENG.can_design("breeze") is True
    for name in ENG.ENGINES:
        monkeypatch.setattr(ENG.engine(name), "enabled", lambda: True)
        monkeypatch.setattr(ENG.engine(name), "health", lambda timeout=5: True)
    assert "drama" not in ENG.available()
    assert "drama" not in ENG.installed_engines()
    assert ENG.split("drama:abc") == ("drama", "abc")


def test_a_plan_asking_for_drama_is_refused_not_cast(monkeypatch):
    import dialogue_synth as ds
    prov, note = ds.resolve_provider("drama", log=lambda *_: None)
    assert prov is None and "cannot cast" in note


def test_the_shared_sample_rate_holds():
    import dialogue_synth as ds
    assert DT.SAMPLE_RATE == ds.LOCAL_SAMPLE_RATE


def test_point_tags_are_placed_the_elevenlabs_way():
    import dialogue_synth as ds
    out = ds._speech_text("Fine. (sigh) We go.", "", "drama:x")
    assert "[sighs]" in out and "(sigh)" not in out


def _wav_bytes(ms=500, rate=44100):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b"\x00\x01" * int(rate * ms / 1000))
    return buf.getvalue()


def test_speak_sends_the_reference_and_its_transcript_and_no_seed(monkeypatch, tmp_path):
    monkeypatch.setenv("DRAMA_TTS_URL", "http://127.0.0.1:7880")
    monkeypatch.setattr(DT, "REF_DIR", str(tmp_path / "refs"))
    monkeypatch.setattr(DT, "ensure_up", lambda **k: True)
    src = tmp_path / "clip.wav"
    src.write_bytes(_wav_bytes(1200))
    sent = {}

    class _Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): return _wav_bytes(800, rate=44100)

    def fake_urlopen(req, timeout=0):
        sent["url"] = req.full_url
        sent["body"] = json.loads(req.data)
        sent["ref_exists"] = os.path.exists(sent["body"]["references"][0]["audio_path"])
        return _Resp()

    monkeypatch.setattr(DT.urllib.request, "urlopen", fake_urlopen)
    wav = DT.speak("Hello there.", ref_audio_path=str(src), ref_text="We asked twenty people.")
    assert sent["url"].endswith("/v1/audio/speech")
    body = sent["body"]
    assert body["input"] == "Hello there." and "seed" not in body
    ref = body["references"][0]
    assert ref["text"] == "We asked twenty people."
    assert ref["audio_path"].startswith(str(tmp_path / "refs"))
    assert sent["ref_exists"] and not os.path.exists(ref["audio_path"])  # cleaned up
    with wave.open(io.BytesIO(wav), "rb") as w:
        assert w.getframerate() == 24000 and w.getnchannels() == 1


def test_a_reference_with_no_transcript_is_refused_before_any_request(monkeypatch, tmp_path):
    monkeypatch.setenv("DRAMA_TTS_URL", "http://127.0.0.1:7880")
    src = tmp_path / "clip.wav"
    src.write_bytes(_wav_bytes())
    with pytest.raises(ValueError, match="transcript"):
        DT.speak("Hi.", ref_audio_path=str(src), ref_text="")
    with pytest.raises(ValueError, match="reference clip"):
        DT.speak("Hi.")


def test_design_says_what_to_do_instead():
    with pytest.raises(NotImplementedError, match="clone"):
        DT.design("a gravelly voice", "hello")


def test_the_handler_speaks_a_cast_clip_through_drama(monkeypatch):
    src = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "tts.py")).read()
    assert '"drama"' in src.split("PROVIDERS = (", 1)[1].split(")", 1)[0]
    assert 'ENG.voice_id("drama", ENG.asset_id(bz_voice))' in src


def test_a_resampled_line_reports_its_real_length():
    # ffmpeg writing WAV to a pipe leaves the sizes at 0xFFFFFFFF, and the
    # first live run measured every line as 89,478,485 ms. The header has to be
    # ours, not ffmpeg's.
    import shutil
    if not shutil.which("ffmpeg"):
        import pytest
        pytest.skip("ffmpeg not installed")
    import drama_tts as DT
    half_second = DT._wav(b"\x00\x00" * (DT.SAMPLE_RATE // 2), rate=DT.SAMPLE_RATE)
    assert DT.wav_duration_ms(DT._resample(half_second)) == 500
