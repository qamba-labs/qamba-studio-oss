"""The worker half of the capability contract answers the shared golden cases
that director/video_capabilities.test.mjs also runs (COSTU-20)."""
import json
import math
import re
from pathlib import Path

import pytest

import h3_timing
import video_capabilities as VC

ROOT = Path(__file__).resolve().parents[2]
GOLDEN = json.loads((ROOT / "director" / "video_capabilities.cases.json").read_text())

FN = {
    "gridLimits": lambda gid, opts=None: VC.grid_limits(gid, **_kw(opts)),
    "gridOf": VC.grid_of,
    "padFrames": VC.pad_frames,
    "atlasDurations": VC.atlas_durations,
    "atlasEndpoint": VC.atlas_endpoint,
    "atlasRenderSeconds": VC.atlas_render_seconds,
    "videoLimits": VC.video_limits,
    "videoWindow": lambda row, ms, opts=None: VC.video_window(row, ms, **_kw(opts)),
    "blockLimits": lambda entry, opts=None: VC.block_limits(entry, **_kw(opts)),
    "isHostedBlockModel": VC.is_hosted_block_model,
    "hostedBlockLimits": VC.hosted_block_limits,
    "hostedRenderSize": VC.hosted_render_size,
    "checkAtlasMedia": VC.check_atlas_media,
    "planRender": lambda gid, ms, opts=None: VC.plan_render(gid, ms, **_kw(opts)).as_dict(),
    "unboundReferenceTags": VC.unbound_reference_tags,
}


def _kw(opts):
    return dict(opts or {})


def _arg(a):
    return GOLDEN["rows"][a[1:]] if isinstance(a, str) and a.startswith("@") else a


@pytest.mark.parametrize("case", GOLDEN["cases"], ids=[f"{i}-{c['fn']}" for i, c in enumerate(GOLDEN["cases"])])
def test_golden_case(case):
    fn = FN[case["fn"]]
    args = [_arg(a) for a in case["args"]]
    if "error" in case:
        with pytest.raises(VC.CapabilityError) as e:
            fn(*args)
        assert e.value.code == case["error"]
        return
    got = fn(*args)
    if "value" in case:
        assert got == case["value"]
        return
    for k, v in case["expect"].items():
        assert got[k] == v, k


def test_every_golden_fn_is_mapped():
    assert {c["fn"] for c in GOLDEN["cases"]} <= set(FN)


def test_h3_block_ceiling_is_h3_timing():
    g = VC.grid_limits("h3")
    assert g["block_max_ms"] == h3_timing.MAX_CONTENT_MS
    assert g["cap_frames"] == h3_timing.MAX_FRAMES
    assert g["warmup_frames"] == h3_timing.DEFAULT_WARMUP_F
    assert g["block_min_ms"] == h3_timing.MIN_CONTENT_MS
    assert VC.grid_limits("h3", extended=True)["block_max_ms"] == h3_timing.EXTENDED_MAX_CONTENT_MS
    assert VC.grid_limits("h3", extended=True)["max_frames"] == h3_timing.EXTENDED_MAX_FRAMES


def test_pad_frames_is_pad17_on_h3():
    for n in range(1, 760):
        assert VC.pad_frames("h3", n) == h3_timing.pad17(n)


def test_h3_plan_render_matches_plan_block_on_its_own_grid():
    for ms in (1, 500, 2000, 3500, 4000, 6000, 9125, 12000, 14000, 14292, 15083):
        assert VC.plan_render("h3", ms) == h3_timing.plan_block(ms)


def test_ltx_plan_render_stays_inside_241_frames():
    for ms in (4000, 6000, 9000, 9125):
        p = VC.plan_render("ltx", ms)
        assert p.render_f <= 241 and (p.render_f - 1) % 8 == 0
        assert p.trim_start_ms + p.trim_ms <= p.render_ms
    with pytest.raises(VC.CapabilityError) as e:
        VC.plan_render("ltx", 10100)
    assert e.value.code == "over_max"


def test_python_twin_answers_the_same_contract_version_as_the_json():
    contract = json.loads((ROOT / "director" / "video_capabilities.json").read_text())
    assert VC.VERSION == contract["version"]
    src = (ROOT / "director" / "video_capabilities.js").read_text()
    assert 'import contract from "./video_capabilities.json"' in src


BLOCKS = (ROOT / "worker" / "handlers" / "blocks.py").read_text()


def test_launch_render_packs_to_the_episode_models_contract_ceiling():
    launch = BLOCKS.split("def handle_launch_render(")[1].split("\ndef ")[0]
    assert "scene_models.plan_for(" in launch and "scene_models.planner_limits(" in launch
    assert "cap=lambda ms: memory_budget.block_cap_ms(ms" in launch
    assert "h3_timing.max_content_ms(_ext)" not in launch, "every model packed to H3's ceiling"
    # the model is resolved BEFORE the packing it sizes
    assert launch.index("_launch_model = (") < launch.index("planner.plan_blocks(")
    assert '_bp["capability_version"] = VC.VERSION' in launch


def test_master_pass_plans_ltx_on_its_own_grid():
    mp = BLOCKS.split("def handle_master_pass(")[1].split("\ndef ")[0]
    assert 'plan = VC.plan_render("ltx", content_ms)' in mp
    assert 'R.frame_count(block_model, plan.render_ms) if is_ltx and _grid != "ltx"' in mp


def test_the_old_ltx_resnap_could_add_a_grid_step():
    """The bug the LTX plan replaces: H3-padded duration re-snapped to 8n+1."""
    old = h3_timing.frames_to_ms(241)          # 10042
    assert VC.pad_frames("ltx", VC.ms_to_frames_ceil(old)) == 249
    assert VC.plan_render("ltx", 9125).render_f == 241


def test_model_block_limits_reads_the_model_map():
    mm = {"aws": {"models": {
        "minimax-h3-pdd": {"fps": 24, "frame_base": 17, "frame_rem": 5},
        "ltx-25": {"fps": 24, "frame_base": 8, "frame_rem": 1},
        "wan2.2": {}}}}
    import resolve as R
    tier = R.TIER
    mm = {tier: mm["aws"]}
    assert VC.model_block_limits("minimax-h3-pdd", mm=mm)["block_max_ms"] == 14292
    assert VC.model_block_limits("ltx-25", mm=mm)["block_max_ms"] == 9125
    assert VC.model_block_limits("wan2.2", mm=mm) is None
    assert VC.model_block_limits("missing", mm=mm) is None
    assert VC.model_grid("ltx-25", mm=mm) == "ltx"


def test_an_unreadable_model_map_is_not_a_missing_model(monkeypatch):
    import resolve as R
    monkeypatch.setattr(R, "MODEL_MAP_PATH", "/nonexistent/model_map.json")
    assert VC.model_entry("minimax-h3") == ("unreadable", None)
    assert VC.model_block_limits("minimax-h3") is None
    assert VC.model_grid("ltx-25") is None
