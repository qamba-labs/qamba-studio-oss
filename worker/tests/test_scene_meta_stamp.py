"""Stamping `plate_turn` must not wipe the scene's own meta (type, fight,
loras, blocking…) — it did, on every plan since 2026-08-29."""
import inspect

import llm


def test_meta_with_keeps_what_the_row_already_has():
    row = {"id": "s1", "meta": {"type": "action", "fight": False,
                                "loras": [{"key": "combat"}], "blocking": {"map": "x"}}}
    out = llm.meta_with(row, plate_turn=3)
    assert out == {"type": "action", "fight": False, "loras": [{"key": "combat"}],
                   "blocking": {"map": "x"}, "plate_turn": 3}
    assert llm.meta_with({"meta": None}, plate_turn=0) == {"plate_turn": 0}
    assert llm.meta_with(None, plate_turn=1) == {"plate_turn": 1}


def test_the_plate_turn_stamp_reads_the_inserted_row():
    src = inspect.getsource(llm.plan_storyboard)
    assert "meta_with(scene, plate_turn=start_turn)" in src
    # the story dict has no `meta`; reading it is the bug
    assert 'dict(s.get("meta")' not in src
