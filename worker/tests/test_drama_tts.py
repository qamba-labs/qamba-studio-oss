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


def _engines(monkeypatch, up):
    """Make exactly the engines in `up` answer; the rest are not installed."""
    for name in ENG.ENGINES:
        on = name in up
        monkeypatch.setattr(ENG.engine(name), "enabled", lambda on=on: on)
        monkeypatch.setattr(ENG.engine(name), "health", lambda timeout=5, on=on: on)
    monkeypatch.setattr(ENG, "bring_up", lambda name, log=print: name in up)
    monkeypatch.setattr(ENG, "installed", lambda name: name in up)


def test_a_plan_on_drama_designs_on_another_engine_and_speaks_on_drama(monkeypatch):
    import dialogue_synth as ds
    _engines(monkeypatch, {"drama", "breeze"})
    prov, note = ds.resolve_provider("drama", log=lambda *_: None)
    assert prov == "drama" and "designed on breeze" in note
    # Drama down: the designer casts AND speaks, and says so
    _engines(monkeypatch, {"qwen"})
    prov, note = ds.resolve_provider("drama", log=lambda *_: None)
    assert prov == "qwen" and "could not be brought up" in note
    # nothing that can design a voice: refused with the reason, never guessed
    _engines(monkeypatch, {"drama"})
    prov, note = ds.resolve_provider("drama", log=lambda *_: None)
    assert prov is None and "design" in note


def test_a_drama_cast_records_the_designers_clip_under_dramas_key(monkeypatch):
    import dialogue_synth as ds
    _engines(monkeypatch, {"drama", "breeze"})
    seen = {}
    def design(name, voice, ident, pid, engine="breeze"):
        seen["engine"] = engine
        return {"asset_id": "clip-1", "ref_text": "t", "instruction": "i"}
    monkeypatch.setattr(ds, "design_voice", design)
    monkeypatch.setattr(ds.sb, "patch", lambda *a, **k: None)
    entry = {"id": "e1", "name": "Mara", "doc": {"voice": "low, dry"}, "identity_line": ""}
    vid = ds.cast_local_voice(entry, "p1", engine="drama")
    assert seen["engine"] == "breeze", "Drama cannot design; the clip comes from a designer"
    assert vid == "drama:clip-1"
    assert entry["doc"]["voice_provider"] == "drama"
    assert entry["doc"]["drama_voice"]["designed_on"] == "breeze"
    # ...and that is the voice every later line resolves to
    assert ds._voice_of_doc(entry["doc"]) == "drama:clip-1"


def test_elevenlabs_v4_rides_the_character_and_the_cache_key():
    import dialogue_synth as ds
    assert ds.provider_el_model("elevenlabs-v4") == "eleven_v4"
    assert ds.provider_el_model("elevenlabs") is None
    beats = [{"dialogue": [{"speaker": "Mara", "line": "We close at nine."}]}]
    cast = lambda doc: [{"id": "e1", "name": "Mara", "doc": doc}]
    v3 = ds.plan_lines(beats, cast({"el_voice_id": "voiceA", "voice_provider": "elevenlabs"}))[0]
    v4 = ds.plan_lines(beats, cast({"el_voice_id": "voiceA", "voice_provider": "elevenlabs",
                                    "el_model": "eleven_v4"}))[0]
    assert "el_model" not in v3 and v4["el_model"] == "eleven_v4"
    # a v3 line hashes exactly as it always did; v4 never shares its clip
    assert v3["key"] == ds.line_key("voiceA", v3["speech_text"])
    assert v4["key"] != v3["key"]
    # the conversation endpoint is v3's: a v4 run is assembled line by line
    assert ds._assembled([v4]) and not ds._assembled([v3])
    assert ds.exchange_key([v3]) != ds.exchange_key([v4])
    # an unknown model on the entry is ignored rather than sent
    odd = ds.plan_lines(beats, cast({"el_voice_id": "voiceA", "el_model": "eleven_v9"}))[0]
    assert "el_model" not in odd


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


def test_a_delivery_note_reaches_drama_and_v4_as_a_direction_and_v3_as_a_table_tag():
    import dialogue_synth as ds
    assert ds.direction_tag("annoyed, under his breath.") == "[annoyed, under his breath]"
    assert ds.direction_tag("") == "" and ds.direction_tag(None) == ""
    # brackets in a note cannot open a second tag
    assert ds.direction_tag("[shouting] <whisper>") == "[shouting whisper]"
    assert len(ds.direction_tag("x" * 400)) <= 92
    drama = ds._speech_text("I'm fine. (sigh) Really.", "barely holding it together", "drama:clip")
    assert drama.startswith("[barely holding it together] ") and "[sighs]" in drama
    v4 = ds._speech_text("Status report.", "low, gravelly, tired", "voiceA", el_model="eleven_v4")
    assert v4 == "[low, gravelly, tired] Status report."
    # v3 is unchanged: one tag from the fixed table, or none
    v3 = ds._speech_text("Status report.", "low, gravelly, tired", "voiceA")
    assert v3 == f"{ds.tag_for('low, gravelly, tired')} Status report.".strip()
