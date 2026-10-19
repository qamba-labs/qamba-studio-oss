"""The compiler's A/B levers (h3_prompt PROMPT ARMS, research/maestro2/
director-prompting.md A2 Changes 3-4 and A8).

Every arm is OFF by default and the defaults must compile byte-identically —
the arms exist to be measured against today's prompt, so "off" has to mean
today's prompt exactly. Each arm then changes only its own sentences.
"""
import re

import h3_prompt as H
from tests.test_no_bookkeeping import CAST, FACES, LINE_REFS, _kw

PROP = {"kind": "look", "role": "prop", "slot": 3, "name": "the brass Lodestar",
        "desc": "the brass Lodestar", "shot_idxs": [2]}


def _c(arms=None, **over):
    return H.compile_block(**_kw(arms=arms, **over))


def _all(out):
    return "\n".join(v for v in out.values() if isinstance(v, str))


def test_no_arms_is_todays_prompt_exactly():
    for over in ({}, {"audio_refs": LINE_REFS}, {"ref_slots": [*FACES, PROP]}):
        base = H.compile_block(**_kw(**over))
        assert _c(None, **over) == base
        assert _c({}, **over) == base
        assert "arms" not in base


def test_arm_a_is_the_default_guard():
    d = _c({"speech_guard": "A"}, audio_refs=LINE_REFS)["description"]
    assert H._ONLY_THE_LINES in d
    assert "listens without speaking" in d or "lips move" in d


def test_arm_b_drops_the_listener_clause_and_says_once_in_order():
    out = _c({"speech_guard": "B"}, audio_refs=LINE_REFS)
    d = out["description"]
    assert H._LINES_ONCE in d and H._ONLY_THE_LINES not in d
    assert "lips move" not in d and "listens" not in d
    assert "After the last line" not in d
    assert out["arms"] == {"speech_guard": "B"}


def test_arm_c_gives_each_speaker_their_own_follow_through():
    d = _c({"speech_guard": "C"}, audio_refs=LINE_REFS)["description"]
    # Rui's identity says "man", Sato's says "woman"
    assert "He closes his lips." in d and "She closes her lips." in d
    assert H._LINES_ONCE in d


def test_arm_e_keeps_everyone_quiet_after_the_last_line():
    d = _c({"speech_guard": "E"}, audio_refs=LINE_REFS)["description"]
    assert H._LINES_ONCE_THEN_QUIET in d
    assert "lips move" not in d


def test_a_silent_block_keeps_its_own_guard_whatever_the_arm():
    silent = _kw(beats=[{**b, "dialogue": []} for b in _kw()["beats"]])
    for arm in "ABCE":
        d = H.compile_block(**{**silent, "arms": {"speech_guard": arm}})["description"]
        assert H._NO_SPEECH in d


def test_arm_d_quotes_each_line_once_inside_its_tag():
    quoted = _c(None, audio_refs=LINE_REFS)
    plain = _c({"quote_lines": False}, audio_refs=LINE_REFS)
    assert '"Seven' in quoted["subject_definitions"]
    assert '"Seven' not in plain["subject_definitions"]
    assert "recorded first line of dialogue" in plain["subject_definitions"]
    # the words survive exactly once, in the <d> block
    text = _all(plain)
    assert len(re.findall(r"Seven.s core is cracked", text)) == 1
    assert re.search(r"<d>\[English\] Seven.s core is cracked", plain["description"])


def test_arm_d_on_an_exchange_names_speakers_and_shots_not_words():
    xchg = [{"kind": "exchange", "slot": 1, "start": {"shot_idx": 1, "at_ms": 400},
             "lines": [{"speaker": "Rui Moreno", "line": "Seven's core is cracked.",
                        "shot_idx": 1, "order": 1, "at_ms": 400},
                       {"speaker": "Helene Sato", "line": "Then we seal it.",
                        "shot_idx": 2, "order": 2, "at_ms": 200}]}]
    defs = _c({"quote_lines": False}, audio_refs=xchg)["subject_definitions"]
    assert "recorded conversation between" in defs
    assert "Then we seal it" not in defs
    assert "in [Shot 2]" in defs


def test_identity_arm_says_what_each_reference_is_for():
    out = _c({"identity": True}, ref_slots=[*FACES, PROP])
    defs = out["subject_definitions"]
    assert ("<Subject 1> is Rui Moreno from <Picture 1>: a young man in a navy jacket. "
            "<Picture 1> supplies this person's identity and appearance") in defs
    assert "<Picture 3> gives the design of the brass Lodestar" in defs
    assert "It supplies rendering only" not in defs
    d = out["description"]
    assert "Principal cast: exactly one <Subject 1> and exactly one <Subject 2>, each distinct," in d
    assert H._APPEARANCE_ONLY in d


def test_identity_arm_counts_people_only():
    d = _c({"identity": True})["description"]
    m = re.search(r"Principal cast: (.*?) in every shot", d)
    assert m and "Subject 3" not in m.group(1), "the environment is not a principal"


def test_a_vfx_look_keeps_its_framing_disclaimer_under_the_identity_arm():
    vfx = {"kind": "look", "role": "vfx", "slot": 3, "desc": "the red seams", "shot_idxs": [1]}
    defs = _c({"identity": True}, ref_slots=[*FACES, vfx])["subject_definitions"]
    assert "It supplies rendering only" in defs


# ---- silently (rocky533's anti-mumble tip, the dialogue A/B, 2026-09-26) ----
def test_silently_is_off_by_default():
    d = _c(None, audio_refs=LINE_REFS)["description"]
    assert "silently" not in d


def test_silently_turns_the_listener_clause_into_silently():
    base = _c(None, audio_refs=LINE_REFS)["description"]
    d = _c({"silently": True}, audio_refs=LINE_REFS)["description"]
    assert "listens without speaking" in base
    assert "listens silently" in d and "listens without speaking" not in d
    # nothing else about a speaking shot moves: the words are still said
    assert d.replace("listens silently", "listens without speaking") == base


def test_silently_marks_a_shot_that_carries_no_line():
    from tests.test_no_bookkeeping import _beats
    beats = _beats(dialogue=False)
    base = _c(None, beats=beats)["description"]
    d = _c({"silently": True}, beats=beats)["description"]
    assert d.count(", silently.") == len(beats)
    assert d.replace(", silently.", ".") == base


def test_silently_leaves_a_speaking_shots_action_alone():
    d = _c({"silently": True}, audio_refs=LINE_REFS)["description"]
    assert ", silently." not in d


def test_the_listener_clause_default_wording_is_unchanged():
    import image_prompt as IP
    assert IP.listener_clause("Mira", ["Mira", "Jonah"]) == (
        "Only Mira's lips move on this line; Jonah listens without speaking, "
        "staying visibly in frame and reacting.")
    assert IP.listener_clause("Mira", ["Mira", "Jonah"], silently=True) == (
        "Only Mira's lips move on this line; Jonah listens silently, "
        "staying visibly in frame and reacting.")


# ---- plain_defs (the dialogue A/B: H3 says the opening of an identity line) ----
def test_plain_defs_is_off_by_default():
    out = _c(None, audio_refs=LINE_REFS)
    assert "with this appearance" not in _all(out)


def test_plain_defs_drops_the_colon_and_the_speaking_label():
    base = _c(None, audio_refs=LINE_REFS)["subject_definitions"]
    d = _c({"plain_defs": True}, audio_refs=LINE_REFS)["subject_definitions"]
    assert "with this appearance — " in d
    for c in CAST:
        ident = c["identity_line"]
        assert f": {ident[0].upper()}{ident[1:]}" not in d and f": {ident}" not in d
    assert "speaking in the target video" not in d
    # the lines themselves are untouched
    assert _c({"plain_defs": True}, audio_refs=LINE_REFS)["description"] == \
        _c(None, audio_refs=LINE_REFS)["description"]
    assert base != d


def test_plain_defs_keeps_a_name_at_the_start_capitalised():
    import copy
    cast = copy.deepcopy(CAST)
    cast[0]["identity_line"] = "Rui Moreno wears a navy jacket"
    d = _c({"plain_defs": True}, cast=cast)["subject_definitions"]
    assert "with this appearance — Rui Moreno wears a navy jacket." in d
