"""Arm C of the storyboard A/B: one panel per shot, up to 4
(research/maestro2/references-storyboards.md §2.5, §4.4).

Two panels per block leaves shots 3+ with no composition picture, which is the
gap the composed board was built to close. `params.max_panels` stages more,
default 2 — so every block planned or re-rendered without it stages exactly
what it did. The panels past the first two only take room identity does not
need: an arm that bought panels with people's sheets would be judged on the
identity drift it caused, not on the panels.
"""
import handlers.blocks as B
from handlers.blocks import IDENT_FLOOR, PICTURE_CAP, budget_refs, panel_cap
from tests.test_ref_budget import env, ident, panels, props
from tests.test_ref_plan_recompute import _asset, _beat, _fixture


def test_the_cap_defaults_to_two_and_clamps():
    assert panel_cap(None) == 2
    assert panel_cap({}) == 2
    assert panel_cap({"max_panels": 4}) == 4
    assert panel_cap({"max_panels": "3"}) == 3
    assert panel_cap({"max_panels": 9}) == 4
    assert panel_cap({"max_panels": 1}) == 1
    assert panel_cap({"max_panels": 0}) == 2          # unset, not "none": arm E is panel_refs=false
    assert panel_cap({"max_panels": "lots"}) == 2


def test_the_default_budget_is_unchanged():
    for plan in (ident(8) + env() + panels(4) + props(2),
                 ident(3) + env() + panels(4),
                 ident(4) + env() + panels(2) + props(1)):
        assert budget_refs(plan) == budget_refs(plan, max_panels=2)
        assert sum(1 for e in budget_refs(plan) if e["purpose"] == "scene_ref") <= 2


def test_undertow_b60_fits_three_panels():
    """The note's own budget check: four cast, one location, three shots."""
    out = budget_refs(ident(4) + env() + panels(3), max_panels=4)
    assert sum(1 for e in out if e["purpose"] == "scene_ref") == 3
    assert sum(1 for e in out if e["purpose"] == "character") == 4
    assert len(out) <= PICTURE_CAP


def test_extra_panels_never_evict_a_persons_sheet():
    plan = ident(5) + env() + panels(4)
    out = budget_refs(plan, max_panels=4)
    # 8 slots: 1 plate, 5 people, then the two panels identity could spare
    assert sum(1 for e in out if e["purpose"] == "character") == 5
    assert sum(1 for e in out if e["purpose"] == "scene_ref") == 2
    assert sum(1 for e in out if e["purpose"] == "character") >= IDENT_FLOOR


def test_extra_panels_outrank_props():
    out = budget_refs(ident(2) + env() + panels(4) + props(2), max_panels=4)
    assert sum(1 for e in out if e["purpose"] == "scene_ref") == 4
    assert sum(1 for e in out if e["purpose"] == "look") == 1   # what is left: 8-1-2-4


def test_order_is_preserved():
    plan = ident(3) + env() + panels(4) + props(1)
    out = budget_refs(plan, max_panels=4)
    assert out == [e for e in plan if e in out]


def _four_shot_block(monkeypatch):
    entries = [{"id": "env1", "name": "Obs", "kind": "environment", "doc": {}}]
    assets = [_asset("env1", "master")]
    beats = [_beat(f"bt{i}", [], meta={"panel_asset_id": f"panel{i}"}) for i in range(4)]
    return _fixture(monkeypatch, cast_ids=[], entries=entries, assets=assets, beats=beats)


def test_ref_plan_stages_a_panel_per_shot_under_arm_c(monkeypatch):
    block, ctx = _four_shot_block(monkeypatch)
    plan = B.ref_plan_for(block, ctx, params={"max_panels": 4})
    got = [e for e in plan if e["purpose"] == "scene_ref"]
    assert [e["shot_idxs"] for e in got] == [[1], [2], [3], [4]]


def test_ref_plan_default_is_still_two(monkeypatch):
    block, ctx = _four_shot_block(monkeypatch)
    assert len([e for e in B.ref_plan_for(block, ctx) if e["purpose"] == "scene_ref"]) == 2
    assert len([e for e in B.ref_plan_for(block, ctx, params={})
                if e["purpose"] == "scene_ref"]) == 2


def test_the_flag_rides_a_render_payload_onto_params():
    """A master_pass payload carrying `max_panels` at the top level reaches
    the effective params `ref_plan_for` reads (recompute_refs)."""
    assert "max_panels" in B._BLOCK_FLAGS
    assert B._block_params({"max_panels": 4})["max_panels"] == 4
