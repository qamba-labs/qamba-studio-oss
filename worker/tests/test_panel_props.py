"""Panels stage the prop sheets their shots name (OWNER_DECISIONS_v2 item 8).

`scene_panel_specs` had a prop branch that no caller fed, so no panel ever
staged a prop: Undertow EP01 v2's orange skiff was a fan hovercraft in some
panels and a sleek speedboat in others, and each block copied its own panel
over the prop sheet it was also handed.
"""
import pathlib

import image_prompt as IP
import llm

JONAH = {"id": "c-jonah", "name": "Jonah Okafor", "identity_line": "a man with locs", "doc": {}}
MIRA = {"id": "c-mira", "name": "Mira Okafor", "identity_line": "a woman in a field jacket", "doc": {}}
CANALS = {"id": "e-canals", "name": "Old Quarter Canals", "identity_line": "drowned streets"}
SKIFF = {"id": "p-skiff", "name": "Jonah's skiff", "identity_line": "a battered orange hover-skiff"}
COMPASS = {"id": "p-compass", "name": "Jonah's brass compass", "identity_line": "a brass compass"}


def _shot(action, camera="a medium shot, tracking", cast=("Jonah Okafor", "Mira Okafor")):
    return {"camera": camera, "action": action, "dialogue": [], "cast": list(cast), "meta": {}}


def _spec(action, model, **kw):
    [(anchors, spec)] = llm.scene_panel_specs(
        [_shot(action, **kw)], [JONAH, MIRA], CANALS, style="live action",
        cast_cap=IP.panel_cast_cap(model), wide_faces=IP.wide_face_cap(model),
        prop_rows=[SKIFF, COMPASS], max_anchors=IP.panel_ref_cap(model))
    return anchors, spec


def test_the_shot_names_its_prop_and_the_panel_stages_its_sheet():
    anchors, spec = _spec("Jonah swerves the orange skiff hard as Mira braces", "gpt-image-2.5-flare")
    ids = [a["entry_id"] for a in anchors]
    assert "p-skiff" in ids and "p-compass" not in ids
    assert ids.index("p-skiff") == len(ids) - 1, "props ride after the faces and the plate"
    assert "Jonah's skiff (prop reference)" in spec["refs"]
    assert {"kind": "prop", "name": "Jonah's skiff",
            "identity": "a battered orange hover-skiff"} in spec["ref_subjects"]


def test_a_prop_never_pushes_a_face_or_the_plate_out():
    # Qwen-Image-Edit takes three pictures: two faces and the plate fill them
    anchors, _ = _spec("Jonah swerves the orange skiff hard as Mira braces", "qwen-edit")
    kinds = [a["entry_id"] for a in anchors]
    assert kinds.count("p-skiff") == 0 and "e-canals" in kinds and len(kinds) == 3
    # Krea 2's node takes four: the prop takes the one free slot
    anchors, _ = _spec("Jonah swerves the orange skiff hard as Mira braces", "krea2")
    assert [a["entry_id"] for a in anchors][-1] == "p-skiff" and len(anchors) == 4


def test_a_shot_that_names_no_prop_stages_none():
    anchors, spec = _spec("Mira looks back over the water", "h3-image-turbo")
    assert all(not a["entry_id"].startswith("p-") for a in anchors)
    assert all(s.get("kind") != "prop" for s in spec["ref_subjects"])


def test_the_ref_caps_follow_the_family():
    assert IP.panel_ref_cap("h3-image-turbo") == 9
    assert IP.panel_ref_cap("sensenova-u1") == 9
    assert IP.panel_ref_cap("qwen-edit") == 3
    assert IP.panel_ref_cap("qwen-image-2.1") == 9
    assert IP.panel_ref_cap("gpt-image-2.5-flare") == 6
    assert IP.panel_ref_cap("grok-imagine-image-2.0") == 5
    assert IP.panel_ref_cap("krea2") == 4


def test_the_h3_envelope_calls_a_prop_an_object_not_a_person():
    _anchors, spec = _spec("Jonah swerves the orange skiff hard as Mira braces", "h3-image-turbo")
    out = IP._h3_panel(spec)
    prop_def = next(line for line in out.splitlines() if "Jonah's skiff" in line
                    and line.startswith("<Subject"))
    assert "the object in <Picture" in prop_def and "wardrobe" not in prop_def
    assert "partially_preserved — the object's design" in out


def test_both_panel_callers_feed_the_props():
    src = (pathlib.Path(llm.__file__)).read_text(encoding="utf-8")
    calls = [i for i in range(len(src)) if src.startswith("built = scene_panel_specs(", i)]
    assert len(calls) == 2
    for i in calls:
        call = src[i:i + 1400]
        assert "prop_rows=panel_props" in call and "max_anchors=image_prompt.panel_ref_cap(" in call
