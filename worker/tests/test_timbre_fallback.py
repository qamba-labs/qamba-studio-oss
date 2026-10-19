"""The voice-timbre fallback has refs to fall back ON.

With a dialogue spine (default on) the ref plan used to be built as if the audio
were LOCKED — at launch (`locked or bool(spine)`) and on `recompute_refs`
(`audio_mode == "locked"`, read before the master pass flips a spine block onto
the reference path). So no dialogue block's plan carried voice-timbre entries,
and on the reference path — the default since 2026-08-30 — a block whose
recorded lines could not be staged (a conversation that does not fit the
planned cuts, a synth failure) logged "timbre refs instead" and staged NOTHING:
H3 invented every voice. Measured on a 27 s pass (x30s, `voices=0`, research
x30s/RESULTS.md). These pin the rule that fixes it.
"""
import inspect

import handlers.blocks as B
from tests.test_ref_plan_recompute import _asset, _beat, _stub_sb


def test_only_a_real_lock_takes_the_audio_slots():
    f = B.audio_slots_spoken_for
    # not locked at all
    assert f("native", None, None) is False
    assert f(None, "dialogue", "locked") is False
    # a music master always owns them; locked_kind defaults to music
    assert f("locked", None, None) is True
    assert f("locked", "music", "ref") is True
    # a dialogue spine only on the audiolock
    assert f("locked", "dialogue", None) is False, "the reference path is the default"
    assert f("locked", "dialogue", "ref") is False
    assert f("locked", "dialogue", "track") is False
    assert f("locked", "dialogue", "LOCKED") is True


def _speaking_block(monkeypatch, locked):
    entries = [{"id": "jo", "name": "Jonah", "kind": "character", "doc": {},
                "voice_ref_asset_id": "jo-voice"},
               {"id": "mi", "name": "Mira", "kind": "character", "doc": {},
                "voice_ref_asset_id": "mi-voice"}]
    assets = [_asset("jo", "face"), _asset("mi", "face")]
    beats = [_beat("bt1", ["Jonah", "Mira"],
                   dialogue=[{"speaker": "Jonah", "line": "I don't go back there."},
                             {"speaker": "Mira", "line": "Then everyone goes under."}])]
    _stub_sb(monkeypatch, {"entries": entries, "assets": assets})
    scenes = [{"id": "sc1", "idx": 0, "slug": "CABIN", "cast_ids": ["jo", "mi"],
               "environment_id": None, "meta": {}}]
    block = {"id": "b1", "idx": 0, "scene_ids": ["sc1"], "beat_ids": ["bt1"]}
    return block, B.ref_plan_ctx(scenes, beats, "proj1", locked=locked)


def test_a_spine_block_on_the_reference_path_plans_its_speakers_voices(monkeypatch):
    locked = B.audio_slots_spoken_for("locked", "dialogue", "ref")
    block, ctx = _speaking_block(monkeypatch, locked)
    voices = [e["name"] for e in B.ref_plan_for(block, ctx) if e["purpose"] == "voice"]
    assert voices == ["Jonah", "Mira"]


def test_the_audiolock_still_plans_none(monkeypatch):
    locked = B.audio_slots_spoken_for("locked", "dialogue", "locked")
    block, ctx = _speaking_block(monkeypatch, locked)
    assert not [e for e in B.ref_plan_for(block, ctx) if e["purpose"] == "voice"]


def _src(fn):
    return inspect.getsource(fn)


def test_launch_does_not_treat_every_spine_as_a_lock():
    src = _src(B.handle_launch_render)
    assert "locked=locked or bool(spine)" not in src.replace("\n", " ").replace("  ", " ")
    assert "audio_slots_spoken_for(" in src


def test_recompute_reads_the_effective_dialogue_audio():
    src = _src(B.handle_master_pass)
    # the recompute's ctx must go through the helper, not `audio_mode == "locked"`
    i = src.index('if payload.get("recompute_refs")')
    window = src[i:i + 1600]
    assert "audio_slots_spoken_for(" in window
    assert 'locked=block.get("audio_mode") == "locked"' not in window
