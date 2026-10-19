"""Where the image style clause goes — an A/B arm, off by default
(research/maestro2/director-prompting.md A21).

`spec.style_position` "tail" (the default) keeps the clause last and
cap-exempt; "lead" moves the SAME words to the front, so position is the only
variable an A/B of it measures. The browser twins (sheetPrompt.ts,
panelPrompt.ts) are pinned by golden cases in gen_sheet_golden.py and
gen_panel_golden.py.
"""
import pytest

import image_prompt as IP

FACE = {"kind": "character", "role": "face", "name": "Mara Vale",
        "identity": "a woman in her fifties with a grey bob and round glasses",
        "style": "2D cel anime"}
ENV = {"kind": "environment", "role": "master", "name": "Watch shop",
       "identity": "a cramped watch repair shop, brass clocks on every wall",
       "style": "2D cel anime"}
PANEL = {"kind": "panel", "style": "2D cel anime", "camera": "a medium shot",
         "action": "Mara Vale turns the watch over", "cast": [{"name": "Mara Vale"}],
         "location": {"name": "Watch shop"}}
FAMILIES = ["krea2", "h3", "openai", "sensenova"]


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("spec", [FACE, ENV, PANEL], ids=["face", "env", "panel"])
def test_the_default_is_the_tail_exactly(spec, family):
    base = IP.compose(spec, family)
    assert IP.compose({**spec, "style_position": "tail"}, family) == base
    assert IP.compose({**spec, "style_position": None}, family) == base
    assert IP.compose({**spec, "style_position": "anything else"}, family) == base


def test_lead_moves_the_same_stack_clause_to_the_head():
    tail = IP.compose(FACE, "krea2")
    lead = IP.compose({**FACE, "style_position": "lead"}, "krea2")
    clause = IP._style_clause(FACE["style"], "stack", "character")
    assert tail.endswith(clause)
    assert lead.startswith(clause + ", ")
    # the same words, only moved
    assert sorted(lead.split(", ")) == sorted(tail.split(", "))


def test_lead_moves_the_same_prose_sentence_to_the_front():
    tail = IP.compose(FACE, "h3")
    lead = IP.compose({**FACE, "style_position": "lead"}, "h3")
    sentence = IP._style_clause(FACE["style"], "prose", "character")
    assert tail.endswith(sentence)
    assert lead.startswith(sentence + " ")
    assert "A tight head-and-hair portrait" in lead


def test_the_leading_clause_stays_cap_exempt():
    """The tail clause is exempt from the 70-word cap because capping the
    joined string amputated it on the richest identities. Leading must not
    lose that: the body is capped, the clause never."""
    long_identity = ", ".join(f"detail number {i}" for i in range(60))
    spec = {**FACE, "role": "full_body", "identity": long_identity, "style_position": "lead"}
    out = IP.compose(spec, "krea2")
    assert out.startswith(IP._style_clause(FACE["style"], "stack", "character"))


def test_a_location_keeps_its_terminal_empty_place_line_when_style_leads():
    for fam in ("krea2", "openai"):
        out = IP.compose({**ENV, "style_position": "lead"}, fam)
        assert out.endswith(IP.ENVIRONMENT_EMPTY + ".")


def test_panel_prose_and_the_h3_envelope_lead_with_the_style_sentence():
    lead = IP.compose({**PANEL, "style_position": "lead"}, "openai")
    assert lead.startswith("In the style of a 2D cel anime storyboard frame.")
    spec = {**PANEL, "style_position": "lead",
            "ref_subjects": [{"kind": "character", "name": "Mara Vale"}]}
    env = IP.compose(spec, "h3")
    desc = env.split("detailed_description:\n", 1)[1]
    assert desc.startswith("In the style of a 2D cel anime storyboard frame.")


def test_the_bracketed_panel_already_leads_with_style_and_ignores_the_arm():
    base = IP.compose(PANEL, "krea2")
    assert base.startswith("[STYLE]:")
    assert IP.compose({**PANEL, "style_position": "lead"}, "krea2") == base
