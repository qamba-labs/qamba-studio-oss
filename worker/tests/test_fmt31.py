"""FMT 31: a sentence never names a person the block has no picture of, and a
design language / palette states a condition only where the block is in it.

Measured on Undertow EP01 v2 (OWNER_DECISIONS_v2 items 9 and 10):
- b88 staged only a hologram; its carried context said Jonah "closes his eyes as
  a tear runs into his beard" and both seeds drew an unreferenced bearded man.
- b122's positions line said Mira was "facing Jonah Okafor" beside only her
  sheet; the render drew Jonah as a second Mira.
- b125-b130: every block carried "…; failing, it stutters into crackling
  red-orange seams", and the restored Veil rendered red.
"""
import h3_prompt as H
import storyplan as S

CAST = [{"name": "Mira Okafor", "identity_line": "a young woman in a dark jacket"},
        {"name": "Jonah Okafor", "identity_line": "a man with red-tied locs"}]
MIRA = [{"kind": "character", "name": "Mira Okafor", "slot": 1}]
VEIL = ("The Veil is a translucent sheet of pale cyan hard light rippling with slow "
        "hexagonal patterns; failing, it stutters into crackling red-orange seams")


def _beats(action="Mira pulls the lever with both hands", pos=None):
    return [{"action": action, "camera": "a close-up on Mira", "start_ms": 0,
             "duration_ms": 5000, "cast_names": ["Mira Okafor"],
             "meta": {"cast": ["Mira Okafor"]},
             "positions": pos or {"Mira Okafor": "at the lever, facing Jonah Okafor"},
             "dialogue": []}]


def _compile(**over):
    kw = dict(render_ms=5500, warmup_ms=500, aspect="16:9", style="anime", medium="film",
              beats=_beats(), cast=CAST, environment={"name": "control room",
                                                      "palette": "navy, screen cyan, alarm red, brushed steel"},
              mode="r2v", ref_slots=list(MIRA), vfx_language=VEIL)
    kw.update(over)
    return H.compile_block(**kw)


def _text(out):
    return "\n".join(v for v in out.values() if isinstance(v, str))


def test_a_position_never_names_someone_unstaged():
    d = _compile()["description"]
    assert "Jonah" not in d
    assert "Mira Okafor is at the lever, facing out of frame" in d


def test_carried_context_drops_the_clauses_about_an_unstaged_person():
    prev = ("Adaeze's hologram flickers; Jonah closes his eyes as a tear runs into his beard"
            " — with Jonah Okafor's final line already spoken there in full")
    out = _compile(prev_closing=prev, ref_slots=[{"kind": "chain", "slot": 2}, *MIRA])
    defs = out["subject_definitions"]
    assert "Jonah" not in defs and "beard" not in defs
    assert "Adaeze's hologram flickers" in defs
    assert "with the final line already spoken there in full" in defs


def test_a_staged_persons_name_is_never_eaten_by_a_shorter_one():
    cast = [{"name": "Guide Rei", "identity_line": "a guide"}, {"name": "Rei", "identity_line": "a girl"}]
    beats = [{"action": "Guide Rei waits", "camera": "a wide", "start_ms": 0, "duration_ms": 4000,
              "cast_names": ["Guide Rei"], "meta": {"cast": ["Guide Rei"]},
              "positions": {"Guide Rei": "at the gate, facing Rei"}, "dialogue": []}]
    d = _compile(cast=cast, beats=beats,
                 ref_slots=[{"kind": "character", "name": "Guide Rei", "slot": 1}])["description"]
    assert "Guide Rei is at the gate, facing out of frame" in d


def test_base_modes_are_untouched():
    out = _compile(mode="t2v", ref_slots=[])
    assert "facing Jonah Okafor" in _text(out)


def test_the_failing_look_only_where_the_block_is_failing():
    calm = _compile(beats=_beats("The Veil re-forms across the sky in pale cyan"))
    assert "crackling red-orange" not in _text(calm)
    assert "pale cyan hard light" in _text(calm)
    failing = _compile(beats=_beats("The Veil flickers, failing over the canal"))
    assert "crackling red-orange seams" in _text(failing)


def test_the_alarm_colour_only_in_an_alarm():
    calm = _text(_compile(beats=_beats("Sato exhales; the wall reads one hundred percent")))
    assert "alarm red" not in calm and "screen cyan" in calm
    alarm = _text(_compile(beats=_beats("Alarms blare as the wall flashes")))
    assert "alarm red" in alarm


def test_unconditional_design_language_is_left_alone():
    plain = "Every spell is a ribbon of gold light"
    assert S.stated_design(plain, "anything") == plain
    assert S.stated_palette("navy, gold", "anything") == "navy, gold"


def test_seam_state_arm_hands_over_an_arrangement_not_an_action():
    out = _compile(arms={"seam_state": True},
                   ref_slots=[{"kind": "chain_cut", "slot": 2}, *MIRA],
                   prev_closing="Mira lunges for the lever and shouts",
                   prev_state="Mira Okafor is at the lever, facing the window",
                   own_state="Mira Okafor stands at the lever and begins to pull it")
    defs, d = out["subject_definitions"], out["description"]
    assert "The preceding shot ended with this arrangement: Mira Okafor is at the lever" in defs
    assert "cuts in on it from its own angle" in defs
    assert "lunges" not in defs, "the action handoff is replaced, not added to"
    assert "The final shot comes to rest on this arrangement: Mira Okafor stands at the lever;" in d
    assert "begins to" not in d


def test_seam_state_off_keeps_todays_handoff():
    out = _compile(ref_slots=[{"kind": "chain_cut", "slot": 2}, *MIRA],
                   prev_closing="Mira lunges for the lever", prev_state="whatever",
                   own_state="whatever")
    assert "The preceding clip ended as Mira lunges for the lever" in out["subject_definitions"]
    assert "comes to rest" not in out["description"]


def test_seam_state_is_scrubbed_of_speech_and_motion():
    assert S.seam_state('Mira stands at the lever and begins to pull it as she shouts "Now!"') \
        == "Mira stands at the lever"
    assert S.state_after_fallback({"Rui Moreno": "at the table, facing Sato"}) \
        == "Rui Moreno is at the table, facing Sato"
