"""A block checks its storyboard panels against their shots before it stages
them (OWNER_DECISIONS_v2 item 8): the panel is the strongest picture a block is
handed, and H3 copies it — its mistakes included."""
from handlers import blocks as B

SPEC = {"ref_subjects": [
    {"kind": "character", "name": "Mira Okafor", "identity": "…"},
    {"kind": "location", "name": "Old Quarter Canals", "identity": "…"}]}


def _beat(action, cast=("Mira Okafor", "Jonah Okafor"), camera="a medium shot"):
    return {"camera": camera, "action": action, "dialogue": [], "meta": {"cast": list(cast)}}


def test_a_panel_that_matches_its_shot_passes():
    assert B.panel_mismatch(SPEC, _beat("Mira braces against the gunwale")) == (False, None)


def test_a_person_the_shot_no_longer_names_drops_the_panel():
    drop, note = B.panel_mismatch(SPEC, _beat("Jonah swerves hard, alone at the controls"))
    assert drop and "Mira Okafor" in note


def test_a_pronoun_shot_is_not_judged_on_people():
    assert B.panel_mismatch(SPEC, _beat("They hold on as the hull scrapes"))[0] is False


def test_a_prop_the_panel_was_drawn_without_is_reported_not_dropped():
    drop, note = B.panel_mismatch(SPEC, _beat("Mira braces as the orange skiff swerves"),
                                  ["Jonah's skiff", "Jonah's brass compass"])
    assert not drop and "Jonah's skiff" in note and "compass" not in note
    staged = {"ref_subjects": SPEC["ref_subjects"] + [
        {"kind": "prop", "name": "Jonah's skiff", "identity": "…"}]}
    assert B.panel_mismatch(staged, _beat("Mira braces as the orange skiff swerves"),
                            ["Jonah's skiff"]) == (False, None)


def test_a_panel_with_no_recorded_spec_is_left_alone():
    assert B.panel_mismatch(None, _beat("anything")) == (False, None)


def test_the_check_runs_before_a_panel_is_staged():
    import pathlib
    src = pathlib.Path(B.__file__).read_text(encoding="utf-8")
    i = src.index("staged_panels = 0")
    seg = src[i:i + 2400]
    assert seg.index("panel_mismatch(") < seg.index('plan.append({"purpose": "scene_ref"')
