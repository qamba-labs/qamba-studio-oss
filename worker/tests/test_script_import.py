"""Script import (plan_storyboard `payload.story`) and the per-scene production
controls it carries: an explicit `fight` flag and a scene LoRA plan.

The failures these pin are all silent. An imported script that still ran the
writer would be replaced by an invented one; one whose authored lines went
through the dialogue polish would come back reworded; a `fight: false` action
scene that the choreographer still owned would have its chase rewritten as a
brawl and rendered with the combat adapter; a LoRA plan that did not survive
normalisation would render the scene without the adapter it was planned for.
"""
import json

import storyplan as sp
from handlers.blocks import merge_lora_picks, scene_lora_plan


def _story():
    return {
        "title": "T",
        "world": {"era": "2091", "palette": "teal"},
        "characters": [
            {"name": "Mira", "role": "lead", "identity_line": "early thirties, short hair",
             "voice": "an alto"},
            {"name": "Jonah", "role": "lead", "identity_line": "late twenties, locs",
             "voice": "a baritone"},
        ],
        "environments": [{"name": "Canal", "identity_line": "a drowned street"}],
        "scenes": [
            {"slug": "CHASE", "type": "action", "fight": False, "environment": "Canal",
             "cast": ["Mira", "Jonah"], "duration_ms": 12000,
             "loras": [{"key": "realism", "strength": 0.6, "purpose": "faces at speed"},
                       {"key": "realism"}, "bogus", {"strength": 1}],
             "beats": [{"label": "go", "action": "The skiff tears down the canal.",
                        "dialogue": [{"speaker": "Mira", "line": "Behind us!",
                                      "delivery": "shouting"}]}]},
            {"slug": "BRAWL", "type": "action", "environment": "Canal",
             "cast": ["Mira", "Jonah"], "duration_ms": 12000,
             "beats": [{"label": "hit", "action": "Jonah strikes.", "dialogue": []}]},
        ],
    }


def test_is_fight_scene_prefers_the_explicit_flag_both_ways():
    assert sp.is_fight_scene({"type": "action"}) is True
    assert sp.is_fight_scene({"type": "action", "fight": False}) is False
    assert sp.is_fight_scene({"type": "quiet", "fight": True}) is True
    assert sp.is_fight_scene({"type": "dialogue"}) is False


def test_normalize_keeps_a_valid_plan_and_drops_junk():
    s = sp.normalize_story(_story())
    chase = next(x for x in s["scenes"] if x["slug"] == "CHASE")
    # dedupe by key, string shorthand accepted, keyless entry dropped
    assert chase["loras"] == [{"key": "realism", "strength": 0.6,
                               "purpose": "faces at speed"}, {"key": "bogus"}]
    assert chase["fight"] is False
    brawl = next(x for x in s["scenes"] if x["slug"] == "BRAWL")
    assert "loras" not in brawl and "fight" not in brawl
    # a non-boolean flag is removed rather than read as truthy
    bad = sp.normalize_story({**_story(), "scenes": [
        {**_story()["scenes"][1], "fight": "yes"}]})
    assert "fight" not in bad["scenes"][0]


def test_scene_lora_strength_is_clamped_and_capped():
    plan = sp.normalize_scene_loras([{"key": f"k{i}", "strength": 9} for i in range(9)])
    assert len(plan) == sp.MAX_SCENE_LORAS
    assert all(p["strength"] == 2.0 for p in plan)


def test_fight_scenes_respects_the_flag():
    s = sp.normalize_story(_story())
    assert [x["slug"] for x in sp.fight_scenes(s)] == ["BRAWL"]


def test_import_skips_the_writer_and_keeps_lines_verbatim():
    calls = []

    def ask(stage, contract, messages, max_tokens):
        calls.append(stage)
        if stage == "cinematographer":
            return json.dumps({"scenes": [
                {"slug": "CHASE", "shots": [
                    {"beat": "go", "duration_ms": 6000,
                     "camera": "a wide tracking shot; the camera tracks alongside",
                     "action": "The skiff tears down the canal.", "cast": ["Mira", "Jonah"],
                     "dialogue": [{"speaker": "Mira", "line": "Behind us!"}]},
                    {"beat": "go", "duration_ms": 6000,
                     "camera": "a close-up on Mira; handheld",
                     "action": "Mira looks back.", "cast": ["Mira"], "dialogue": []}]},
                {"slug": "BRAWL", "shots": [
                    {"beat": "hit", "duration_ms": 6000, "camera": "a medium shot; static",
                     "action": "Jonah strikes.", "cast": ["Jonah"], "dialogue": []},
                    {"beat": "hit", "duration_ms": 6000, "camera": "a wide shot; static",
                     "action": "Mira ducks.", "cast": ["Mira"], "dialogue": []}]}]})
        return "{}"

    story, shots, notes = sp.run_pipeline(
        brief_json="{}", treatment="", ask=ask, note=lambda s: None,
        target_ms=24000, story=_story(), keep_dialogue=True, want_score=False)
    # the writer, the editor and every dialogue-rewrite stage were skipped
    assert "writer" not in calls and "editor" not in calls
    assert not {"voice", "character", "punchup"} & set(calls)
    lines = [d["line"] for sh in shots["CHASE"] for d in sh["dialogue"]]
    assert lines == ["Behind us!"]
    # the plan and the flag survive into the pipeline's story
    chase = next(x for x in story["scenes"] if x["slug"] == "CHASE")
    assert chase["fight"] is False and chase["loras"][0]["key"] == "realism"
    # the caller's dict is not mutated by the import
    assert _story()["scenes"][0]["loras"][1] == {"key": "realism"}


def test_scene_lora_plan_unions_scenes_and_takes_the_lower_strength():
    scenes = [
        {"slug": "A", "meta": {"loras": [{"key": "realism", "strength": 0.8,
                                          "purpose": "close-ups"}]}},
        {"slug": "B", "meta": {"loras": [{"key": "realism", "strength": 0.5,
                                          "purpose": "quiet talk"},
                                         {"key": "combat", "strength": 1.0}]}},
        None,
    ]
    plan = scene_lora_plan(scenes)
    realism = next(p for p in plan if p["key"] == "realism")
    assert realism["strength"] == 0.5 and realism["scenes"] == ["A", "B"]
    assert "close-ups" in realism["purpose"] and "quiet talk" in realism["purpose"]
    assert [p["key"] for p in plan] == ["realism", "combat"]


def test_merge_lora_picks_never_doubles_a_key_and_keeps_the_block_strength():
    picks = [{"key": "realism", "strength": 0.3}]
    merged = merge_lora_picks(picks, [{"key": "realism", "strength": 0.9},
                                      {"key": "combat", "strength": 1.0}])
    assert merged == [{"key": "realism", "strength": 0.3},
                      {"key": "combat", "strength": 1.0}]
    assert merge_lora_picks(None, []) == []


def test_an_unreadable_blocking_revision_drops_only_the_scenes_it_was_for():
    """gpt-6-sol, 2026-09-23: one scene sent back for revision, a reply that
    would not parse, and all 21 scenes of blocking thrown away with it."""
    ok_start = {"Mira": {"at": "the bow", "facing": "ahead", "doing": "crouched"},
                "Jonah": {"at": "the stern", "facing": "Mira", "doing": "steering"}}
    first = json.dumps({"scenes": [
        {"slug": "CHASE", "map": "a narrow canal", "start": ok_start, "beats": []},
        # BRAWL leaves Mira out of the start map -> blocking_issues -> revision
        {"slug": "BRAWL", "map": "a pier", "beats": [],
         "start": {"Jonah": {"at": "the pier", "facing": "Mira", "doing": "standing"}}},
    ]})
    asks = {"blocking": 0}
    notes = []

    def ask(stage, contract, messages, max_tokens):
        if stage == "blocking":
            asks["blocking"] += 1
            return first if asks["blocking"] == 1 else "Sorry — here you go: {scenes: [BRAWL"
        return "{}"

    story, _shots, _ = sp.run_pipeline(
        brief_json="{}", treatment="", ask=ask, note=notes.append,
        target_ms=24000, story=_story(), keep_dialogue=True, want_score=False)
    by = {s["slug"]: s for s in story["scenes"]}
    assert asks["blocking"] == 2
    assert by["CHASE"].get("blocking", {}).get("start") == ok_start
    assert "blocking" not in by["BRAWL"]
    assert any("revision unreadable" in n for n in notes)
    assert not any("blocking skipped" in n for n in notes)
