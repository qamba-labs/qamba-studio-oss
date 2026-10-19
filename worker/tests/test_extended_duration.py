"""Experimental single H3 passes up to 30 s (Maestro v2.3.0's opt-in, reproduced).

719 = 17*42 + 5 is the last legal count below 30 s. Opt-in only: the default
ceiling, the planner's default packing and every existing caller are unchanged.
"""
import ast
import os

import h3_timing as T
import planner

SRC = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "blocks.py")).read()


def test_the_extended_ceiling_is_the_last_legal_count_under_30s():
    assert T.EXTENDED_MAX_FRAMES == 719
    assert (T.EXTENDED_MAX_FRAMES - T.FRAME_REM) % T.FRAME_BASE == 0
    assert T.frames_to_ms(T.EXTENDED_MAX_FRAMES) < 30000
    assert T.pad17(T.EXTENDED_MAX_FRAMES + 1) * 1000 / T.FPS > 30000
    assert T.max_frames() == T.MAX_FRAMES == 365
    assert T.max_frames(True) == 719


def test_plan_block_is_unchanged_by_default_and_lifted_when_asked():
    try:
        T.plan_block(20000)
        assert False, "20 s must not fit the standard pass"
    except ValueError:
        pass
    p = T.plan_block(20000, extended=True)
    assert p.render_f <= 719 and (p.render_f - 5) % 17 == 0
    assert p.trim_ms == 20000 and p.warmup_f == T.DEFAULT_WARMUP_F
    near = T.plan_block(T.EXTENDED_MAX_CONTENT_MS, extended=True)
    assert near.render_f <= 719
    # 29.9 s of content still fits by shedding the tail padding, as 15 s does
    p30 = T.plan_block(29900, extended=True)
    assert p30.render_f == 719


def _scene(n, ms, env="e1"):
    return {"id": "s1", "environment_id": env,
            "beats": [{"id": f"b{i}", "duration_ms": ms} for i in range(n)]}


def test_the_packer_packs_to_the_ceiling_it_is_given():
    std = planner.plan_blocks([_scene(8, 3500)], medium="film")
    ext = planner.plan_blocks([_scene(8, 3500)], medium="film",
                              max_content_ms=T.max_content_ms(True))
    assert all(b["t_end_ms"] - b["t_start_ms"] <= T.MAX_CONTENT_MS for b in std)
    assert all(b["t_end_ms"] - b["t_start_ms"] <= T.EXTENDED_MAX_CONTENT_MS for b in ext)
    assert len(ext) < len(std)
    assert sum(b["t_end_ms"] - b["t_start_ms"] for b in ext) == 28000


def test_the_flag_rides_the_block_and_every_planner_reads_it():
    m = __import__("re").search(r"_BLOCK_FLAGS = \(([^)]*)\)", SRC)
    assert m and '"extended_duration"' in m.group(1)
    assert 'plan_block(content_ms,\n                                    extended=bool(params.get("extended_duration")))' in SRC
    # The ceiling may be lowered by the rendering machine's preflight
    # (memory_budget.block_cap_ms) but is always the model's own first — read
    # off the capability contract for the episode's model, extended for H3
    # (COSTU-20).
    assert 'VC.block_limits(_entry, extended=_ext)' in SRC
    assert 'block_cap_ms(\n                                     _limits["block_max_ms"]' in SRC
    assert 'VC.grid_limits(_cgrid, extended=bool(payload.get("extended_duration")))' in SRC
    assert 'h3_timing.max_frames(bool(payload.get("extended_duration")))' in SRC


def test_an_extended_pass_never_stages_a_track_past_the_15s_envelope():
    """The dialogue track is sized to the render, so a 719-frame pass would
    stage one ~30 s reference audio — twice the vendor's 2-15 s envelope. It
    falls back to per-line references instead (source guard: the branch is
    inside handle_master_pass and needs the whole staging path to run)."""
    import pathlib
    src = pathlib.Path("handlers/blocks.py").read_text(encoding="utf-8")
    i = src.index('if _dlg_audio == "track" and plan.render_f > h3_timing.MAX_FRAMES:')
    j = src.index('_dlg_audio = "ref"', i)
    k = src.index("_build_dialogue_track(", i)
    assert i < j < k, "the envelope check must come BEFORE the track is built"
