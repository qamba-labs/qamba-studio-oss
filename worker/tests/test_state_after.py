"""A3's planner half: every shot may carry `state_after`, the visible arrangement
it ends on, and every whitelist that writes beat meta has to name it or it dies
there (the `offscreen` flag died at five of them — CLAUDE.md).
"""
import pathlib

import storyplan as S

WORKER = pathlib.Path(__file__).resolve().parents[1]


def _story():
    return {"characters": [{"name": "Mira Okafor"}, {"name": "Jonah Okafor"}],
            "scenes": [{"slug": "CABIN", "cast": ["Mira Okafor", "Jonah Okafor"],
                        "beats": [{"label": "b", "action": "x", "dialogue": []}]}]}


def test_normalize_keeps_a_clean_state_and_scrubs_the_rest():
    cine = {"scenes": [{"slug": "CABIN", "shots": [
        {"camera": "a close-up on Mira", "action": "Mira grips the lever",
         "cast": ["Mira Okafor"], "duration_ms": 4000,
         "state_after": 'Mira Okafor holds the lever down, facing Jonah Okafor, and begins to shout "Now!"'}]}]}
    out = S.normalize_shots(cine, _story())
    st = out["CABIN"][0].get("state_after")
    assert st and "Mira Okafor holds the lever down" in st
    assert "Jonah" not in st and "shout" not in st and "begins" not in st


def test_a_state_with_nothing_left_is_dropped():
    cine = {"scenes": [{"slug": "CABIN", "shots": [
        {"camera": "a wide", "action": "Mira waits", "cast": ["Mira Okafor"],
         "duration_ms": 4000, "state_after": "she is about to speak"}]}]}
    assert "state_after" not in S.normalize_shots(cine, _story())["CABIN"][0]


def test_the_beat_insert_names_state_after():
    src = (WORKER / "llm.py").read_text(encoding="utf-8")
    assert '{"state_after": sh["state_after"]}' in src


def test_split_and_breath_carry_it_correctly():
    shot = {"camera": "a medium shot", "action": "Mira pulls the lever. The lamps die.",
            "duration_ms": 6000, "dialogue": [], "state_after": "Mira stands in the dark"}
    a, b = S.split_shot(shot)
    assert "state_after" not in a and b["state_after"] == "Mira stands in the dark"
    shots = [{"camera": "c", "action": "a", "dialogue": [{"speaker": "Mira", "line": "Go."}],
              "duration_ms": 3000, "positions": {}, "cast": ["Mira"],
              "state_after": "Mira at the door"}]
    S.add_breath_shot({"slug": "X"}, shots)
    assert shots[-1]["state_after"] == "Mira at the door"


def test_a_retake_that_rewrites_the_action_drops_the_stale_state():
    beats = [{"id": "b1", "action": "Mira waits", "camera": "c", "dialogue": [],
              "duration_ms": 4000, "meta": {"cast": ["Mira"], "state_after": "Mira at the door"}}]
    patches, _ = S.revise_beats(beats, {"shots": [{"n": 1, "action": "Mira runs"}]}, 4000)
    meta = dict(patches).get("b1", {}).get("meta")
    assert meta is not None and "state_after" not in meta
