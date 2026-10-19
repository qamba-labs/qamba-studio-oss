"""Qwen Image 2.1 stages multi-person shots on FULL-BODY sheets (COSTU-44).

Measured on the COSTU pilot panels at their original seeds: with each person's
six-view turnaround staged, a two-hander came back with four people (TIDEWORKS
b2) and a Pim-and-Mira two-shot with two Miras (STILTS b3); with full-body
sheets, exactly the two people, wardrobe intact. A solo shot keeps its
turnaround — the solo framing text fixes that case, and a full-body sheet
copied its own pose into the shot."""
import os

from handlers.images import qwen21_panel_anchors

SRC = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "images.py")).read()

CHAR = ["turnaround", "full_body", "outfit", "face"]
SATO = {"first": True, "roles": list(CHAR), "entry_id": "sato"}
RUI = {"first": True, "roles": list(CHAR), "entry_id": "rui"}
PLATE = {"first": True, "roles": ["alt_angle", "master"], "entry_id": "control"}


def test_two_people_lead_with_their_full_body_sheets():
    out = qwen21_panel_anchors([SATO, RUI, PLATE])
    assert [a["roles"][0] for a in out] == ["full_body", "full_body", "alt_angle"]
    # the rest of each preference order survives, so a missing full-body
    # sheet still falls back to the turnaround
    assert out[0]["roles"] == ["full_body", "turnaround", "outfit", "face"]
    assert [a["entry_id"] for a in out] == ["sato", "rui", "control"], "the staged order is positional"


def test_a_solo_shot_keeps_its_turnaround():
    anchors = [SATO, PLATE]
    assert qwen21_panel_anchors(anchors) is anchors


def test_the_input_is_not_mutated():
    anchors = [SATO, RUI, PLATE]
    qwen21_panel_anchors(anchors)
    assert SATO["roles"][0] == "turnaround" and anchors[0] is SATO


def test_a_location_only_shot_and_odd_shapes_pass_through():
    assert qwen21_panel_anchors([PLATE]) == [PLATE]
    assert qwen21_panel_anchors(None) is None
    assert qwen21_panel_anchors([]) == []


def test_an_anchor_with_no_full_body_role_is_left_alone():
    face_only = {"first": True, "roles": ["face"], "entry_id": "x"}
    out = qwen21_panel_anchors([SATO, face_only])
    assert out[0]["roles"][0] == "full_body" and out[1]["roles"] == ["face"]


def test_the_rule_runs_before_the_anchors_resolve_and_only_on_qwen21():
    body = SRC[SRC.index("def handle_image_gen"):]
    i_rule = body.index("qwen21_panel_anchors(payload.get(\"anchors\"))")
    i_resolve = body.index("_resolve_anchor(payload, anchor_roles)")
    assert i_rule < i_resolve
    assert '== "qwen21"' in body[:i_rule], "gated on the model's family"
