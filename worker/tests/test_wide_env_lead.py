"""A block of wide shots that names nobody stages its location first.

Undertow EP01 b48 — "an extreme wide shot at water level; tracking the tram-boat through the tunnel", wordless, its
action naming nobody — staged the scene roster's turnarounds in slots 1-3 (the pronoun fallback) ahead of the location,
and H3 opened on character close-ups for ~60% of the block. The panel path decides the same thing by shot size
(`image_prompt.location_leads`); `ref_plan_for` now does too, for a block whose EVERY shot is a wide and whose beats
name NOBODY. OFF by default on the b48 evidence ("lead" changed nothing, "drop" removed the grey sheet portraits
but the envelope still declares the cast); both are opt-in arms.
"""
import handlers.blocks as B
from tests.test_ref_plan_recompute import _asset, _beat, _fixture

WIDE = "an extreme wide shot at water level; tracking the tram-boat through the tunnel"


def _plan(monkeypatch, beats_spec, params=None, start_frame=False):
    entries = [{"id": "jonah", "name": "Jonah", "kind": "character", "doc": {}},
               {"id": "mira", "name": "Mira", "kind": "character", "doc": {}},
               {"id": "env1", "name": "Tunnel", "kind": "environment", "doc": {}}]
    assets = [_asset("jonah", "turnaround"), _asset("mira", "turnaround"), _asset("env1", "master")]
    beats = []
    for i, (camera, action) in enumerate(beats_spec):
        b = _beat(f"bt{i}", ["Jonah", "Mira"], meta={"start_frame_asset_id": "sf-1"} if start_frame and i == 0 else None)
        b["camera"], b["action"] = camera, action
        beats.append(b)
    block, ctx = _fixture(monkeypatch, cast_ids=["jonah", "mira"], entries=entries, assets=assets, beats=beats)
    return [e.get("purpose") for e in B.ref_plan_for(block, ctx, params)]


def test_off_by_default_the_order_is_unchanged(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel")])
    assert got[0] == "character"


def test_lead_puts_the_place_first(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel"),
                              ("a wide shot down the flooded tunnel", "the boat slides past the lamps")],
                params={"wide_env_lead": "lead"})
    assert got[0] == "environment"
    assert got.count("character") == 2          # the cast is still staged, after the place


def test_drop_stages_no_cast_sheet(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel")],
                params={"wide_env_lead": "drop"})
    assert "character" not in got and got[0] == "environment"


def test_a_close_shot_anywhere_in_the_block_keeps_the_cast_first(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel"),
                              ("a close-up at the tiller", "a hand on the tiller")],
                params={"wide_env_lead": "lead"})
    assert got[0] == "character"


def test_a_wide_that_names_someone_keeps_them_first(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "Mira steers the tram-boat through the tunnel")],
                params={"wide_env_lead": "lead"})
    assert got[0] == "character"


def test_the_other_arm_keeps_the_old_order(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel")],
                params={"wide_env_lead": False})
    assert got[0] == "character"


def test_a_start_frame_still_takes_picture_one(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel")], start_frame=True,
                params={"wide_env_lead": "lead"})
    assert got[:2] == ["start_frame", "environment"]


def test_the_flag_rides_a_block_and_a_single_render():
    assert "wide_env_lead" in B._BLOCK_FLAGS
    assert B._block_params({"wide_env_lead": False}) == {"wide_env_lead": False}


def test_place_stages_no_cast_sheet_either(monkeypatch):
    got = _plan(monkeypatch, [(WIDE, "tracking the tram-boat through the tunnel")],
                params={"wide_env_lead": "place"})
    assert "character" not in got and got[0] == "environment"


def _row(camera, action, dialogue=None):
    return {"camera": camera, "action": action, "meta": {"cast": ["Jonah", "Mira"]}, "dialogue": dialogue or []}


def test_wide_nameless_is_the_same_test_over_beat_rows():
    assert B.wide_nameless([_row(WIDE, "tracking the tram-boat through the tunnel"),
                            _row("a wide shot down the flooded tunnel", "the boat slides past the lamps")])
    assert not B.wide_nameless([_row(WIDE, "Mira steers the tram-boat through the tunnel")])
    assert not B.wide_nameless([_row(WIDE, "tracking the boat"), _row("a close-up at the tiller", "a hand")])
    line = {"speaker": "Mira", "line": "Hold on."}
    assert not B.wide_nameless([_row(WIDE, "the boat slides on", [line])])            # an on-screen speaker is named
    assert B.wide_nameless([_row(WIDE, "the boat slides on", [{**line, "offscreen": True}])])  # a V.O. is not
    assert not B.wide_nameless([])


def test_place_compiles_no_cast_only_where_the_plan_staged_none():
    import ast
    src = open(B.__file__).read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    at = body.index('params.get("wide_env_lead") == "place"')
    gate = body[at:body.index("compiler_cast = []", at)]
    assert 'purpose") == "character"' in gate and "wide_nameless(beats)" in gate
    assert at < body.index("PC.compile_block(")
