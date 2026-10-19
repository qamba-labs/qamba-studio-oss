"""A launch can render a PILOT first and RESUME the rest later, and an episode
launched without a model renders on the project's picked one."""
import ast
import os

import pytest

from handlers import blocks as B

SRC = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "blocks.py")).read()

SCENES = [{"id": "s1", "slug": "VEIL_COLD_OPEN"}, {"id": "s2", "slug": "TIDEWORKS_ALARM"},
          {"id": "s3", "slug": "STILTS_MARKET"}, {"id": "s4", "slug": "BARGE_REUNION"}]
ROWS = [
    {"id": "b0", "idx": 0, "scene_ids": ["s1"], "chain_from_block_id": None},
    {"id": "b1", "idx": 1, "scene_ids": ["s1", "s2"], "chain_from_block_id": "b0"},
    {"id": "b2", "idx": 2, "scene_ids": ["s2"], "chain_from_block_id": "b1"},
    {"id": "b3", "idx": 3, "scene_ids": ["s3"], "chain_from_block_id": None},
    {"id": "b4", "idx": 4, "scene_ids": ["s3"], "chain_from_block_id": "b3"},
    {"id": "b5", "idx": 5, "scene_ids": ["s4"], "chain_from_block_id": None},
]


def test_a_pilot_queues_every_block_touching_a_named_scene():
    sel, notes = B.pilot_selection(ROWS, SCENES, ["stilts_market"])
    assert sel == {"b3", "b4"}
    assert notes == []


def test_scene_ids_and_slugs_both_name_a_scene():
    sel, _ = B.pilot_selection(ROWS, SCENES, ["s1", "TIDEWORKS_ALARM"])
    assert sel == {"b0", "b1", "b2"}


def test_an_unknown_scene_refuses_rather_than_queueing_nothing():
    with pytest.raises(ValueError, match="NO_SUCH_SCENE"):
        B.pilot_selection(ROWS, SCENES, ["STILTS_MARKET", "NO_SUCH_SCENE"])


def test_a_pilot_block_chaining_from_a_held_one_is_named():
    sel, notes = B.pilot_selection(ROWS, SCENES, ["TIDEWORKS_ALARM"])
    # b1 spans s1+s2 so it is in; b2 chains from b1 (in) — fine; b1 chains
    # from b0, which is held.
    assert sel == {"b1", "b2"}
    assert len(notes) == 1 and "b2" in notes[0] and "predecessor" in notes[0]


def test_resume_queues_only_planned_blocks_in_order_with_their_chain_deps():
    blocks = [
        {"id": "b0", "idx": 0, "status": "generated", "chain_from_block_id": None},
        {"id": "b1", "idx": 1, "status": "queued", "chain_from_block_id": "b0"},
        {"id": "b3", "idx": 3, "status": "planned", "chain_from_block_id": None},
        {"id": "b2", "idx": 2, "status": "planned", "chain_from_block_id": "b1"},
        {"id": "b4", "idx": 4, "status": "planned", "chain_from_block_id": "b3"},
        {"id": "b5", "idx": 5, "status": "planned", "chain_from_block_id": "b9"},
    ]
    out = B.resume_order(blocks, {"b1": "job-b1"})
    assert [b["id"] for b, _ in out] == ["b2", "b3", "b4", "b5"]
    deps = {b["id"]: d for b, d in out}
    assert deps["b2"] == ("job", "job-b1")     # predecessor still rendering
    assert deps["b3"] is None
    assert deps["b4"] == ("new", "b3")         # queued earlier in this run
    assert deps["b5"] is None                  # predecessor rendered or absent


def test_resume_never_replans():
    fn = SRC[SRC.index("def handle_launch_render"):]
    head = fn[:fn.index("scenes = sb.get(")]
    assert "_resume_launch(" in head, "resume must branch off before the planner runs"
    body = SRC[SRC.index("def _resume_launch"):SRC.index("# ---", SRC.index("def _resume_launch"))]
    assert "plan_blocks" not in body and "generation_blocks?storyboard_id" in body
    assert "delete" not in body.lower()


def test_a_launch_without_a_model_takes_the_projects_picked_one():
    fn = SRC[SRC.index("def handle_launch_render"):SRC.index("def _queue_block_jobs")]
    # Resolved BEFORE the packing it sizes (COSTU-20), then stamped on _bp.
    i_fb = fn.index("_project_video_key(ep[\"project_id\"])")
    i_plan = fn.index("planner.plan_blocks(")
    i_bp = fn.index("_bp = _block_params(payload)")
    i_stamp = fn.index('_bp["model_key"] = _picked')
    i_rows = fn.index('sb.insert("generation_blocks"')
    assert i_fb < i_plan, "the model is known before the blocks are packed for it"
    assert i_bp < i_stamp < i_rows, "the fallback must land before the blocks are written"


def test_the_launch_and_the_resume_queue_a_block_through_one_function():
    tree = ast.parse(SRC)
    calls = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name in ("handle_launch_render", "_resume_launch"):
            calls[node.name] = [c.func.id for c in ast.walk(node)
                                if isinstance(c, ast.Call) and isinstance(c.func, ast.Name)]
    assert "_queue_block_jobs" in calls["handle_launch_render"]
    assert "_queue_block_jobs" in calls["_resume_launch"]


def test_a_launch_can_ask_for_sparse_attention_and_every_block_carries_it():
    """The Director's launch_render passes it at the TOP level of the payload;
    _block_params lifts it onto each planned block, so a pilot and its resume
    render alike (resume never re-plans, it reuses the blocks' own params)."""
    assert B._block_params({"sparse_attention": True}) == {"sparse_attention": True}
    src = open(os.path.join(os.path.dirname(__file__), "..", "director_tools.py")).read()
    body = src[src.index('if name == "launch_render":'):src.index('if name == "retake_block":')]
    assert 'pl["sparse_attention"]' in body
    js = open(os.path.join(os.path.dirname(__file__), "..", "..", "director", "tools.js")).read()
    case = js[js.index('case "launch_render": {'):js.index('case "retake_block": {')]
    assert "sparse_attention: input.sparse_attention" in case
