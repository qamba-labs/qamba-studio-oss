"""COSTU-41: whether a line can be RECORDED here is asked of the engine the
character is cast on — any engine `voice_engines` knows, not ElevenLabs or
Breeze by name. A Qwen-only machine used to cast a whole episode on Qwen at
plan time and then have the spine, the master pass and the animatic all decide
nothing could be recorded, with a silent animatic as the only symptom."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

import dialogue_synth as DS  # noqa: E402
import voice_engines as ENG  # noqa: E402


def _box(monkeypatch, *, installed=(), el=False):
    monkeypatch.delenv("ATLAS_CLOUD_API_KEY", raising=False)     # Qwen Audio's key
    if el:
        monkeypatch.setenv("ELEVENLABS_API_KEY", "k")
    else:
        monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    monkeypatch.setattr(ENG, "installed", lambda n: n in installed)
    monkeypatch.setattr(ENG, "installed_engines",
                        lambda: [n for n in ENG.ENGINES if n in installed])


def test_a_qwen_only_box_can_record(monkeypatch):
    _box(monkeypatch, installed=("qwen",))
    assert DS.enabled()
    assert DS.recording_blocker(ENG.voice_id("qwen", "a1")) is None


def test_a_line_cast_on_an_engine_this_box_lacks_names_that_engine(monkeypatch):
    _box(monkeypatch, installed=("qwen",))
    why = DS.recording_blocker(ENG.voice_id("breeze", "a1"))
    assert why, "breeze is not configured here, so the line cannot be recorded"


def test_a_vendor_voice_needs_the_key(monkeypatch):
    _box(monkeypatch, installed=("qwen",))
    assert "ELEVENLABS_API_KEY" in DS.recording_blocker("OZ0L6eISlOejga3XjDFt")
    _box(monkeypatch, installed=(), el=True)
    assert DS.recording_blocker("OZ0L6eISlOejga3XjDFt") is None


def test_nothing_installed_is_the_one_box_that_cannot_record(monkeypatch):
    _box(monkeypatch)
    assert not DS.enabled()
    why = DS.no_engine_reason()
    assert why.startswith("no speech engine on this machine")
    assert "ELEVENLABS_API_KEY" in why


def test_the_refusal_names_the_speaker_and_the_engine(monkeypatch):
    _box(monkeypatch, installed=("qwen",))
    with pytest.raises(RuntimeError) as e:
        DS._require_recordable([
            {"speaker": "Dennis", "voice_id": ENG.voice_id("qwen", "a1")},
            {"speaker": "Priya", "voice_id": ENG.voice_id("breeze", "a2")},
        ])
    assert "Priya" in str(e.value) and "breeze" in str(e.value)
    assert "Dennis" not in str(e.value)


def test_unvoiced_speakers_are_named_in_first_heard_order():
    cast = [{"id": "e1", "name": "Dennis", "doc": {"qwen_voice": {"asset_id": "a1"}}},
            {"id": "e2", "name": "Priya", "doc": {}}]
    beats = [{"dialogue": [{"speaker": "Tam", "line": "hi"},
                           {"speaker": "Dennis", "line": "hello"}]},
             {"dialogue": [{"speaker": "Priya", "line": "yes"},
                           {"speaker": "Tam", "line": "again"}]}]
    assert DS.unvoiced_speakers(beats, cast) == ["Tam", "Priya"]
