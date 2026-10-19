"""A shot whose action comes before its line is sized for both
(OWNER_DECISIONS_v2 item 2c). On Undertow EP01 v2 a told onset moved a late
line in one block of four; the three that did not move all asked for an action
first ("finally looks up … as he answers", "stays very still"), and H3 performs
a first-written action before the line whatever it is told."""
import pathlib

import dialogue_synth as DS
import h3_prompt as H
import storyplan as S

WORKER = pathlib.Path(S.__file__).resolve().parent


def test_the_action_first_shapes_are_found():
    for t in ("Jonah finally looks up from the charts as he answers",
              "Rui stays very still, then answers her",
              "She sets down the mug and then says it",
              "After a long pause, Priya answers",
              "He turns to the window before he speaks",
              "Mira remains silent"):
        assert S.action_before_line(t), t


def test_simultaneous_or_speech_only_is_not():
    for t in ("Mira answers as she climbs aboard",
              "Jonah shouts over the wind",
              "The skiff races forward",
              "Sato says it flatly, looking at the wall",
              ""):
        assert not S.action_before_line(t), t


def test_the_planner_floor_adds_the_lead_only_to_a_speaking_action_first_shot():
    line = [{"speaker": "Jonah", "line": "We go tonight, before the tide turns."}]
    plain = {"action": "Jonah answers as he looks up", "dialogue": line}
    first = {"action": "Jonah finally looks up and then answers", "dialogue": line}
    silent = {"action": "Jonah stays very still", "dialogue": []}
    assert S.shot_floor_ms(first) == S.shot_floor_ms(plain) + S.ACTION_LEAD_MS
    assert S.shot_floor_ms(silent) == S.SHOT_MIN_MS


def test_the_measured_floor_takes_it_too():
    base = DS.shot_floor_from_measured([2000])
    assert DS.shot_floor_from_measured([2000], action_ms=1500) == base + 1500


def test_both_measured_callers_pass_it():
    for rel in ("llm.py", "handlers/blocks.py"):
        src = (WORKER / rel).read_text(encoding="utf-8")
        i = src.index("DS.shot_floor_from_measured(")
        assert "action_ms=storyplan.action_lead_ms(" in src[i:i + 200], rel


def test_the_cinematographer_is_told():
    assert "A line HUNG ON AN ACTION is spoken DURING it" in S.CINE_CONTRACT


CAST = [{"name": "Rui Moreno", "identity_line": "a man in a grey coat"}]
BEATS = [{"action": "Rui finally looks up from the charts", "camera": "a close-up on Rui",
          "start_ms": 0, "duration_ms": 5000, "cast_names": ["Rui Moreno"],
          "meta": {"cast": ["Rui Moreno"]}, "positions": {},
          "dialogue": [{"speaker": "Rui Moreno", "line": "Then we go tonight."}]}]


def _shot1(**kw):
    out = H.compile_block(render_ms=5500, warmup_ms=500, aspect="16:9", style="live action",
                          medium="film", beats=BEATS, cast=CAST,
                          environment={"name": "chart room"}, mode="t2v", ref_slots=[], **kw)
    return next(l for l in out["description"].split("\n") if l.startswith("[Shot 1]"))


def test_speech_first_arm_puts_the_line_before_the_action():
    off, on = _shot1(), _shot1(arms={"speech_first": True})
    assert off.index("finally looks up") < off.index("<d>")
    assert on.index("<d>") < on.index("finally looks up") < on.index("A close-up on Rui")
    assert sorted(off) == sorted(on), "same words, reordered"
