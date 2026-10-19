"""An extended (30 s) pass carries at most three lines (OWNER_DECISIONS_v2 item
13c): four or more go as one recorded conversation, which could not be placed
across a 27.4 s pass, and the fallback performed the lines late and cut off."""
import h3_timing
import planner as P

EXT = h3_timing.max_content_ms(True)


def _scene(beats, env="e1"):
    return {"id": "s1", "environment_id": env,
            "beats": [{"id": f"b{i}", "duration_ms": ms,
                       "dialogue": [{"speaker": "A", "line": "Word " * 3}] * n}
                      for i, (ms, n) in enumerate(beats)]}


def _lens(blocks):
    return [b["t_end_ms"] - b["t_start_ms"] for b in blocks]


def test_a_wordless_stretch_packs_past_the_standard_ceiling():
    blocks = P.plan_blocks([_scene([(9000, 0)] * 3)], medium="film", max_content_ms=EXT)
    assert max(_lens(blocks)) > h3_timing.MAX_CONTENT_MS


def test_three_lines_may_ride_an_extended_pass():
    blocks = P.plan_blocks([_scene([(9000, 1), (9000, 1), (9000, 1)])], medium="film",
                           max_content_ms=EXT)
    assert max(_lens(blocks)) > h3_timing.MAX_CONTENT_MS


def test_a_talkier_stretch_keeps_the_standard_ceiling():
    # any two of these beats carry four lines
    blocks = P.plan_blocks([_scene([(9000, 2), (9000, 2), (9000, 2)])], medium="film",
                           max_content_ms=EXT)
    assert max(_lens(blocks)) <= h3_timing.MAX_CONTENT_MS
    for b in blocks:
        assert b["t_end_ms"] - b["t_start_ms"] >= h3_timing.MIN_CONTENT_MS


def test_a_three_line_extended_block_is_allowed_beside_a_talky_one():
    blocks = P.plan_blocks([_scene([(9000, 2), (9000, 2), (9000, 1)])], medium="film",
                           max_content_ms=EXT)
    for b in blocks:
        ms = b["t_end_ms"] - b["t_start_ms"]
        n = {"b0": 2, "b1": 2, "b2": 1}
        assert ms <= h3_timing.MAX_CONTENT_MS or sum(n[i] for i in b["beat_ids"]) <= 3


def test_the_standard_mode_is_unchanged():
    beats = [(4000, 2), (5000, 0), (4000, 1), (6000, 0)]
    blocks = P.plan_blocks([_scene(beats)], medium="film")
    assert max(_lens(blocks)) <= h3_timing.MAX_CONTENT_MS
    assert P._fits(h3_timing.MAX_CONTENT_MS, 9, h3_timing.MAX_CONTENT_MS)
