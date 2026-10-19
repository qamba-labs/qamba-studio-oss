"""A chained block that CUTS from its predecessor takes the preceding clip's final
frame as CONTINUITY, not as its opening frame (blocks.CHAIN_OPEN).

Told to open a new shot on the old shot's exact frame, H3 dissolved from one into
the other: 35 of Undertow's 37 ghost-flagged blocks were chained, the judge wrote
"the face of the previous character superimposed over Jonah's face" (b79), and on
the current code b35 held its predecessor's Sato for four seconds of a shot that
is Rui walking in to speak.
"""
import ast

import pytest

import h3_prompt as hp
from handlers import blocks as B


def _compile(ref_slots, **kw):
    return hp.compile_block(
        render_ms=8000, warmup_ms=500, aspect="16:9", style="cinematic", medium="series",
        beats=[{"start_ms": 0, "duration_ms": 8000, "action": "Rui walks in and stops at the table",
                "camera": "medium shot", "cast_names": ["Rui"], "dialogue": [], "sfx": "footsteps"}],
        cast=[{"name": "Rui", "identity_line": "Rui, a man in a navy work jacket"}],
        environment=None, ref_slots=ref_slots, audio_mode="native",
        prev_closing=kw.pop("prev_closing", "Sato looks up at the monitors"), **kw)


def test_a_block_opens_on_the_frame_only_when_its_first_shot_continues():
    assert B.chain_opens_on_frame(["b7", "b8"], ["b5", "b7"]) is True       # a split beat
    assert B.chain_opens_on_frame(["b8", "b9"], ["b6", "b7"]) is False      # a cut
    assert B.chain_opens_on_frame([], ["b7"]) is False
    assert B.chain_opens_on_frame(["b7"], []) is False


@pytest.mark.parametrize("want,mode,prev,expect", [
    ("auto", "r2v", ["x", "a"], False),       # continues the same beat
    ("auto", "r2v", ["x", "z"], True),        # a new shot: cut
    ("frame", "r2v", ["x", "z"], False),      # the old behaviour on request
    ("cut", "r2v", ["x", "a"], True),
    ("auto", "i2v", ["x", "z"], False),       # i2v opens on its source image by definition
    (None, "r2v", ["x", "z"], True),          # absent = auto
    ("fresh", "r2v", ["x", "z"], True),       # fresh decides as auto does
    ("fresh", "r2v", ["x", "a"], False),
    ("nonsense", "r2v", ["x", "z"], True),    # unknown = auto
])
def test_which_chained_blocks_cut(monkeypatch, want, mode, prev, expect):
    monkeypatch.setattr(B.sb, "get", lambda path, *a, **k: [{"beat_ids": prev}])
    block = {"chain_from_block_id": "p1", "beat_ids": ["a", "b"], "mode": mode}
    params = {"chain_open": want} if want else {}
    assert B._chain_cuts(block, params, {}) is expect


def test_a_lookup_failure_keeps_the_old_opening(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("db down")
    monkeypatch.setattr(B.sb, "get", boom)
    assert B._chain_cuts({"chain_from_block_id": "p1", "beat_ids": ["a"]}, {}, {}) is False


def test_the_cut_frame_is_continuity_not_the_opening():
    cut = hp.full_prompt_text(_compile([{"slot": 1, "kind": "chain_cut"},
                                        {"slot": 2, "kind": "character", "name": "Rui", "role": "face"}]))
    assert "cuts from it to [Shot 1]" in cut
    assert "partially_preserved - the space, the lighting and the wardrobe" in cut
    assert "is the first frame of [Shot 1]" not in cut
    assert "keyframe completion" not in cut
    assert "begins from <Picture 1>" not in cut
    assert "the target video cuts to what happens next" in cut
    assert "continues FROM that completed moment" not in cut


def test_a_continuing_chain_is_worded_as_before():
    frame = hp.full_prompt_text(_compile([{"slot": 1, "kind": "chain"},
                                          {"slot": 2, "kind": "character", "name": "Rui", "role": "face"}]))
    assert "is the first frame of [Shot 1], the exact final frame of the preceding clip" in frame
    assert "fully_preserved - the target video opens on the preceding clip's final frame" in frame
    assert "continues FROM that completed moment" in frame
    assert "cuts from it" not in frame


def test_the_master_pass_drops_motion_context_and_the_opening_on_a_cut():
    src = open("handlers/blocks.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    assert 'ref_slots.append({"slot": slot, "kind": "chain_cut" if chain_cut else "chain"})' in body
    assert "opening = ref_names[0] if (start_entry or (chain_asset and not chain_cut)) else None" in body
    assert 'mode == "r2v" and chain_asset and not chain_cut' in body
    assert "chain_open" in B._BLOCK_FLAGS


def test_a_silent_block_is_not_told_about_earlier_dialogue():
    text = hp.full_prompt_text(_compile(
        [{"slot": 1, "kind": "chain"}, {"slot": 2, "kind": "character", "name": "Rui", "role": "face"}],
        prev_closing="Sato looks up at the monitors"))
    assert "No words spoken in the preceding clip" not in text
    assert "no dialogue from before carries over" not in text


def test_the_predecessor_line_is_named_only_to_a_speaking_block(monkeypatch):
    rows = {"generation_blocks": {"beat_ids": ["p1", "p2"]},
            "beats": [{"action": "Sato looks up", "dialogue": [{"speaker": "Sato", "line": "Hold it."}]}]}
    monkeypatch.setattr(B, "_load_block", lambda i: rows["generation_blocks"])
    monkeypatch.setattr(B.sb, "get", lambda path, *a, **k: rows["beats"])
    block = {"chain_from_block_id": "x"}
    assert "final line already spoken" in B._prev_closing(block)
    assert "final line" not in B._prev_closing(block, mention_line=False)
    assert B._pred_tail_talks(block) is True
    rows["beats"] = [{"action": "Sato looks up", "dialogue": []}]
    assert B._pred_tail_talks(block) is False


def test_a_planner_continues_flag_opens_on_the_frame(monkeypatch):
    monkeypatch.setattr(B.sb, "get", lambda path, *a, **k: [{"beat_ids": ["x", "z"]}])
    block = {"chain_from_block_id": "p1", "beat_ids": ["a"], "mode": "r2v"}
    assert B._chain_cuts(block, {}, {}, {"meta": {"continues": True}}) is False
    assert B._chain_cuts(block, {}, {}, {"meta": {}}) is True


def test_a_fresh_cut_stages_no_frame_but_is_still_worded_as_a_cut():
    """chain_open "fresh": no picture of the predecessor at all, and the closing
    sentence must not claim the block "continues FROM" the moment it cuts away
    from (with no chain slot, the old wording took that branch)."""
    fresh = hp.full_prompt_text(_compile([{"slot": 1, "kind": "character", "name": "Rui", "role": "face"}],
                                         cuts_from_prev=True))
    assert "the target video cuts to what happens next" in fresh
    assert "continues FROM that completed moment" not in fresh
    assert "final frame of the preceding clip" not in fresh
    # without the flag, a chained r2v block with no staged frame reads as before
    old = hp.full_prompt_text(_compile([{"slot": 1, "kind": "character", "name": "Rui", "role": "face"}]))
    assert "continues FROM that completed moment" in old


def test_the_master_pass_drops_the_frame_for_a_fresh_cut():
    src = open("handlers/blocks.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    i_fresh = body.index('if chain_cut and _chain_open_mode(params, payload) in ("auto", "fresh"):')
    i_none = body.index("chain_asset = None", i_fresh)
    i_stage = body.index('ref_slots.append({"slot": slot, "kind": "chain_cut" if chain_cut else "chain"})')
    assert i_fresh < i_none < i_stage
    assert "cuts_from_prev=chain_cut" in body


def test_the_predecessor_context_stays_gated_on_a_chain():
    """`prev_closing` is passed only to a block with a past (an IfExp), and the
    cut flag rides beside it — an edit that fused the two once made the context
    unconditional."""
    tree = ast.parse(open("handlers/blocks.py", encoding="utf-8").read())
    calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call)
             and any(k.arg == "cuts_from_prev" for k in n.keywords)]
    assert len(calls) == 1
    kw = {k.arg: k.value for k in calls[0].keywords}
    assert isinstance(kw["prev_closing"], ast.IfExp)
    assert isinstance(kw["cuts_from_prev"], ast.Name) and kw["cuts_from_prev"].id == "chain_cut"


def test_the_default_cut_stages_no_predecessor_frame():
    """auto is the default and its cut branch stages nothing of the predecessor
    (regress-ab round 3); only `cut` still hands the frame over as continuity."""
    assert B._chain_open_mode({}, {}) == "auto"
    src = open("handlers/blocks.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    drop = body.index('if chain_cut and _chain_open_mode(params, payload) in ("auto", "fresh"):')
    keep = body.index("elif chain_cut:", drop)
    assert body.index("chain_asset = None", drop) < keep


def _successor_db(monkeypatch, prev_beats, params=None, mode="r2v", meta=None):
    def get(path, *a, **k):
        if path.startswith("generation_blocks?chain_from_block_id=eq.p1"):
            return [{"id": "s1", "idx": 5, "mode": mode, "beat_ids": ["x", "y"],
                     "params": params or {}, "chain_from_block_id": "p1"}]
        if path.startswith("beats?id=eq.x"):
            return [{"meta": meta or {}}]
        if path.startswith("generation_blocks?id=eq.p1"):
            return [{"beat_ids": prev_beats}]
        return []
    monkeypatch.setattr(B.sb, "get", get)


def test_the_settle_hold_asks_whether_the_successor_opens_on_the_frame(monkeypatch):
    _successor_db(monkeypatch, ["a", "b"])                      # a new shot: it cuts
    assert B.successor_opens_on_frame("p1") is False
    _successor_db(monkeypatch, ["a", "x"])                      # the same beat continues
    assert B.successor_opens_on_frame("p1") is True
    _successor_db(monkeypatch, ["a", "b"], params={"chain_open": "frame"})
    assert B.successor_opens_on_frame("p1") is True
    _successor_db(monkeypatch, ["a", "b"], meta={"continues": True})
    assert B.successor_opens_on_frame("p1") is True
    _successor_db(monkeypatch, ["a", "b"], mode="i2v")          # i2v opens on its source
    assert B.successor_opens_on_frame("p1") is True


def test_every_take_records_what_it_did_with_the_predecessor_frame():
    src = open("handlers/blocks.py", encoding="utf-8").read()
    assert '"chain_frame": ({"asset_id": chain_asset.get("id"),' in src
    assert '"as": "continuity" if chain_cut else "opening"}' in src
