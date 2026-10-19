"""A block with no lines reads no speech (research/maestro2/director-prompting.md
A16 Change 4, A2 Change 5).

On Undertow EP01, dialogue-free blocks whose compiled prompt still carried a speech
verb came back with unscripted speech 7 times in 10, against 4 in 52 without one.
The two carriers still emitted at FMT 26 were the predecessor's final ACTION
("...and answers hoarsely", or a quote the cut landed inside) and the breath
filler ("no one speaks").
"""
import h3_prompt as H
import storyplan as S
from handlers import blocks as B


def test_speechless_drops_speech_clauses_and_quotes():
    assert S.speechless("Jonah looks back at Mira and answers hoarsely") == \
        "Jonah looks back at Mira"
    assert S.speechless("Mira’s face goes cold as she speaks") == "Mira’s face goes cold"
    assert S.speechless("Kessler says softly, “Touching.") == ""
    assert S.speechless("Sato studies the monitors, then turns") == \
        "Sato studies the monitors, then turns"
    assert S.speechless("") == ""


def _pred(monkeypatch, action, dialogue=None):
    monkeypatch.setattr(B, "_load_block", lambda i: {"beat_ids": ["p1"]})
    monkeypatch.setattr(B.sb, "get", lambda path, *a, **k: [
        {"action": action, "dialogue": dialogue or []}])
    return {"chain_from_block_id": "x"}


def test_a_silent_successor_inherits_the_action_without_its_speech(monkeypatch):
    block = _pred(monkeypatch, "Jonah looks back at Mira and answers hoarsely",
                  [{"speaker": "Jonah", "line": "Not yet."}])
    assert B._prev_closing(block, mention_line=False) == "Jonah looks back at Mira"
    # a speaking successor still gets the whole action and the line guard
    full = B._prev_closing(block)
    assert "answers hoarsely" in full and "final line already spoken" in full


def test_an_action_that_is_all_speech_hands_over_nothing(monkeypatch):
    block = _pred(monkeypatch, "Kessler says softly, “Touching.")
    assert B._prev_closing(block, mention_line=False) is None


def test_silent_successor_carries_no_speech_verb(monkeypatch):
    block = _pred(monkeypatch, "Jonah looks back at Mira and answers hoarsely",
                  [{"speaker": "Jonah", "line": "Not yet."}])
    out = H.compile_block(
        render_ms=6000, warmup_ms=500, aspect="16:9", style="cinematic", medium="series",
        beats=[{"start_ms": 0, "duration_ms": 6000, "action": "Mira stares at the flooded corridor",
                "camera": "a wide shot", "cast_names": ["Mira"], "dialogue": []}],
        cast=[{"name": "Mira", "identity_line": "Mira, a woman in a yellow slicker"}],
        environment=None, ref_slots=[{"slot": 1, "kind": "chain_cut"},
                                     {"slot": 2, "kind": "character", "name": "Mira", "role": "face"}],
        audio_mode="native", prev_closing=B._prev_closing(block, mention_line=False))
    text = H.full_prompt_text(out).replace(H._NO_SPEECH, "")
    assert "Jonah looks back at Mira" in text
    assert not S._SPEECH_VERB.search(text), S._SPEECH_VERB.search(text)


def test_the_breath_filler_never_mentions_speaking():
    shots = S.add_breath_shot({"slug": "S1"}, [{"camera": "a close-up", "action": "Rui speaks",
                                                "dialogue": [{"speaker": "Rui", "line": "Go."}]}])
    assert shots[-1]["action"] == S.BREATH_ACTION
    assert not S._SPEECH_VERB.search(S.BREATH_ACTION)


def test_a_board_planned_with_the_old_filler_compiles_the_new_one():
    old = ("A held, wordless beat: no one speaks and nothing new enters the frame; "
           "only ambient motion continues.")
    beats = [{"id": "b1", "action": old, "camera": "static", "duration_ms": 1750,
              "dialogue": [], "meta": {"breath": True}},
             {"id": "b2", "action": "Rui turns to the door", "camera": "wide", "duration_ms": 3000,
              "dialogue": [], "meta": {}}]
    out = B._beats_for_prompt({"t_start_ms": 0}, beats, {})
    assert out[0]["action"] == S.BREATH_ACTION
    assert out[1]["action"] == "Rui turns to the door"
