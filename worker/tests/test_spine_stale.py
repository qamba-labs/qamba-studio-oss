"""A locked dialogue block refuses a stale spine: measured on Undertow EP01 v2,
b27's lines sit 36 s earlier in its spine than in its window (the locked take
was the room-tone bed) and b43's window holds the previous block's line."""
import pathlib

import dialogue_spine as DSP

BEATS = [{"id": "b1", "dialogue": [{"speaker": "Jonah", "line": "Don't do that."}]},
         {"id": "b2", "dialogue": [{"speaker": "Mira", "line": "You hung Mum on me."}]}]


def _meta(*lines):
    return {"lines": [{"beat_id": b, "line": t, "t0_ms": a, "t1_ms": a + 1500} for b, t, a in lines]}


def test_a_current_spine_is_fine():
    m = _meta(("b1", "Don't do that.", 230700), ("b2", "You hung Mum on me.", 236000))
    assert DSP.spine_stale(m, BEATS, 229989, 13997) is None


def test_lines_placed_for_other_timings_are_stale():
    m = _meta(("b1", "Don't do that.", 193995), ("b2", "You hung Mum on me.", 197225))
    why = DSP.spine_stale(m, BEATS, 229989, 13997)
    assert why and "2 of its 2 speaking shot(s)" in why


def test_another_shots_line_inside_the_window_is_stale():
    m = _meta(("b1", "Don't do that.", 230700), ("b2", "You hung Mum on me.", 236000),
              ("x9", "and the engineer who shot my lane", 233000))
    assert "other shots" in DSP.spine_stale(m, BEATS, 229989, 13997)


def test_a_neighbours_tail_over_the_cut_is_not():
    m = _meta(("x9", "the neighbour's line", 229500), ("b1", "Don't do that.", 230700),
              ("b2", "You hung Mum on me.", 236000))
    assert DSP.spine_stale(m, BEATS, 229989, 13997) is None


def test_a_wordless_block_is_never_stale():
    assert DSP.spine_stale(_meta(), [{"id": "b1", "dialogue": []}], 0, 5000) is None


def test_the_master_pass_checks_before_it_locks():
    from handlers import blocks as B
    src = pathlib.Path(B.__file__).read_text(encoding="utf-8")
    i = src.index("DSP.spine_stale(")
    assert i < src.index('if (_dlg_audio != "locked"')
