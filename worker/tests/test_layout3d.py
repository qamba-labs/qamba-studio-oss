"""The 3D blocking layout stage (layout3d.py), its llm_task, and how a blocking frame reaches a panel
(images._blocking_for + image_prompt). The renderer is TypeScript (src/lib/blocking3d) and is tested
there; this file pins that both halves agree on the vocabulary."""
import json
import os
import re

import pytest

import image_prompt as IP
import layout3d as L3

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TS = os.path.join(ROOT, "src", "lib", "blocking3d")

BEATS = [
    {"id": "b1", "camera": "wide", "action": "x", "meta": {"cast": ["Aiko", "Oru-Tessek"]}, "dialogue": []},
    {"id": "b2", "camera": "close", "action": "x", "meta": {"cast": ["Aiko"]},
     "dialogue": [{"speaker": "Oru-Tessek", "offscreen": True}]},
    {"id": "b3", "camera": "insert", "action": "x", "meta": {"cast": []}, "dialogue": []},
]
NAMES = ["Aiko", "Oru-Tessek"]


def _layout(shots=3):
    return {
        "world": {"ground": "moss", "sky": "night", "weather": "rain"},
        "set": [{"id": "gate", "type": "gate", "at": [0, 0, 0], "width": 4, "height": 4},
                {"type": "spaceship", "at": [0, 0, 0]},
                {"type": "stairs", "from": [0, 6, 0], "to": [0, 0, 10], "width": 3}],
        "cast": {"aiko": {"build": "woman", "height": 1.6, "outfit": "jacket", "hair": "ponytail"}},
        "shots": [
            {"shot": i, "people": [{"name": "aiko", "at": [1, 0], "face": "toward:oru-tessek", "pose": "brace"}],
             "camera": {"subject": "Aiko", "size": "medium", "side": "front"}}
            for i in range(1, shots + 1)
        ],
    }


# ---- vocabulary: one list, two languages -------------------------------------------------------

def _ts_list(src, name):
    m = re.search(rf"export const {name} = \[(.*?)\] as const;", src, re.S)
    assert m, name
    return tuple(re.findall(r'"([^"]+)"', m.group(1)))


def test_the_vocabulary_matches_the_renderer():
    layout_ts = open(os.path.join(TS, "layout.ts")).read()
    for py, ts in (("MATERIALS", "MATERIALS"), ("PIECE_TYPES", "PIECE_TYPES"), ("BUILDS", "BUILDS"),
                   ("OUTFITS", "OUTFITS"), ("HAIRS", "HAIRS"), ("ITEMS", "ITEMS"), ("SIZES", "SIZES"),
                   ("ANGLES", "ANGLES"), ("SIDES", "SIDES")):
        assert getattr(L3, py) == _ts_list(layout_ts, ts), py
    poses_ts = open(os.path.join(TS, "poses.ts")).read()
    assert L3.POSES == _ts_list(poses_ts, "POSE_NAMES")


def test_the_contract_names_every_pose_and_item_it_allows():
    for p in L3.POSES:
        assert p in L3.LAYOUT_CONTRACT
    for i in L3.ITEMS:
        assert i in L3.LAYOUT_CONTRACT


# ---- normalisation ---------------------------------------------------------------------------

def test_normalize_drops_unknown_pieces_and_spells_names_as_the_bible_does():
    out = L3.normalize_layout(_layout(), shots=3, cast_names=NAMES)
    assert [p["type"] for p in out["set"]] == ["gate", "stairs"]
    assert set(out["cast"]) == {"Aiko"}
    p = out["shots"][0]["people"][0]
    assert p["name"] == "Aiko" and p["face"] == "toward:Oru-Tessek"
    assert out["filled"] == []


def test_missing_shots_are_filled_from_the_shot_before():
    out = L3.normalize_layout(_layout(shots=1), shots=3, cast_names=NAMES)
    assert [s["shot"] for s in out["shots"]] == [1, 2, 3]
    assert out["filled"] == [2, 3]
    assert out["shots"][2]["people"][0]["name"] == "Aiko"
    assert out["shots"][2]["camera"]["subject"] == "Aiko"


def test_an_over_the_shoulder_with_nobody_to_look_past_becomes_a_front():
    raw = _layout(1)
    raw["shots"][0]["camera"] = {"subject": "Aiko", "size": "full", "side": "over_shoulder"}
    out = L3.normalize_layout(raw, shots=1, cast_names=NAMES)
    assert out["shots"][0]["camera"]["side"] == "front"


def test_bad_values_fall_back_rather_than_throw():
    out = L3.normalize_layout({"world": {"sky": "mars"}, "shots": [
        {"shot": 1, "people": [{"name": "Z", "at": [1, "x"]}, {"name": "Y", "at": [1, 2], "pose": "moonwalk"}],
         "camera": {"subject": 7, "size": "huge", "lens": 900}}]}, shots=1)
    s = out["shots"][0]
    assert [p["name"] for p in s["people"]] == ["Y"]
    assert s["people"][0]["pose"] == "stand"
    assert s["camera"]["size"] == "medium" and s["camera"]["lens"] == 200
    assert s["camera"]["subject"] == "Y"
    assert out["world"]["sky"] == "day"
    assert L3.normalize_layout(None, shots=0)["shots"] == []


# ---- what a re-ask is for ----------------------------------------------------------------------

def test_issues_name_missing_shots_missing_people_and_unknown_subjects():
    raw = _layout(2)
    raw["shots"][1]["camera"]["subject"] = "the_moon"
    issues = L3.layout_issues(raw, BEATS, NAMES)
    assert any("Shots 3" in x for x in issues)
    assert any("Shot 1: place Oru-Tessek" in x for x in issues)
    assert any("the_moon" in x for x in issues)


def test_an_offscreen_voice_is_not_asked_for():
    assert L3.visible_cast(BEATS[1]) == ["Aiko"]
    issues = L3.layout_issues(_layout(3), BEATS, NAMES)
    assert not any(x.startswith("Shot 2") for x in issues)


def test_a_piece_door_is_a_legal_subject():
    raw = _layout(3)
    raw["set"].append({"id": "hall", "type": "building", "at": [0, 0, 0], "size": [4, 3, 4]})
    raw["shots"][2]["camera"]["subject"] = "hall.door"
    assert not any("hall.door" in x for x in L3.layout_issues(raw, BEATS, NAMES))


def test_scene_layout_reasks_once_and_keeps_the_better_answer():
    calls = []
    first = _layout(1)
    first["shots"][0]["people"].append({"name": "Oru-Tessek", "at": [0, 6], "face": 180})
    second = _layout(3)
    second["shots"][0]["people"].append({"name": "Oru-Tessek", "at": [0, 6], "face": 180})

    def ask(system, messages):
        calls.append(messages[0]["content"])
        return json.dumps(first if len(calls) == 1 else second)

    out = L3.scene_layout({"slug": "TORII", "meta": {}}, BEATS, None,
                          [{"name": "Aiko", "identity_line": "a woman"}, {"name": "Oru-Tessek", "identity_line": "tall"}],
                          ask=ask, log=lambda *_: None)
    assert len(calls) == 2
    assert "YOUR PREVIOUS LAYOUT" in calls[1]
    assert [s["beat_id"] for s in out["shots"]] == ["b1", "b2", "b3"]
    assert out["filled"] == [] and out["issues"] == []


def test_the_message_carries_the_continuity_map_and_every_shot():
    msg = L3.layout_messages(
        {"slug": "TORII", "meta": {"time": "Night", "blocking": {"map": "the gate is at the top",
                                                                  "start": {"Aiko": {"at": "top", "facing": "down"}}}}},
        BEATS, {"name": "TORII STAIR", "identity_line": "a stair", "doc": {"features": ["the gate"]}},
        [{"name": "Aiko", "identity_line": "a woman"}])[0]["content"]
    assert "CONTINUITY MAP: the gate is at the top" in msg
    assert "SHOTS (3):" in msg and "\n3. CAMERA: insert" in msg
    assert "Named features: the gate" in msg


# ---- the task ----------------------------------------------------------------------------------

def test_blocking_layout_writes_the_layout_onto_the_scene(monkeypatch):
    import llm
    import sb
    writes, done = [], []
    scene = {"id": "s1", "slug": "TORII", "idx": 0, "meta": {"time": "Night"}, "environment_id": None,
             "cast_ids": ["c1"], "storyboard_id": "sb1"}

    def get(path):
        if path.startswith("scenes?id=eq.s1&select=meta"):
            return [{"meta": {"time": "Night", "panel_turn": 2}}]
        if path.startswith("scenes?"):
            return [scene]
        if path.startswith("beats?"):
            return [dict(b, idx=i) for i, b in enumerate(BEATS)]
        if path.startswith("bible_entries?id=in."):
            return [{"id": "c1", "name": "Aiko", "identity_line": "a woman"},
                    {"id": "c2", "name": "Oru-Tessek", "identity_line": "tall"}]
        return []

    full = _layout(3)
    full["shots"][0]["people"].append({"name": "Oru-Tessek", "at": [0, 6], "face": 180})
    monkeypatch.setattr(sb, "get", get)
    monkeypatch.setattr(sb, "patch", lambda path, body: writes.append((path, body)))
    monkeypatch.setattr(sb, "job_patch", lambda jid, body: writes.append(("job", body)))
    monkeypatch.setattr(sb, "job_progress", lambda *a, **k: None)
    monkeypatch.setattr(sb, "job_done", lambda jid: done.append(jid))
    monkeypatch.setattr(sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(sb, "record_cost", lambda *a, **k: writes.append(("cost", a)))
    monkeypatch.setattr(llm, "pick_backend", lambda job, p: "claude-api")
    monkeypatch.setattr(llm, "complete", lambda *a, **k: (json.dumps(full), {"cost_usd": 0.1, "backend": "claude-api"}))
    llm.handle_llm_task({"id": "j1", "model_id": "claude-api",
                         "payload": {"task": "blocking_layout", "scene_ids": ["s1"], "project_id": "p1"}})
    scene_write = [b for path, b in writes if path == "scenes?id=eq.s1"]
    assert len(scene_write) == 1
    meta = scene_write[0]["meta"]
    assert meta["panel_turn"] == 2, "the scene's other meta survives"
    assert len(meta["layout3d"]["shots"]) == 3 and meta["layout3d"]["at"]
    assert done == ["j1"]
    assert any(k == "cost" for k, _ in writes)


def test_the_desktop_may_run_it_and_the_price_list_knows_it():
    import plan_cli
    assert "blocking_layout" in plan_cli.TASKS
    mig = os.path.join(ROOT, "supabase", "migrations")
    newest = sorted(f for f in os.listdir(mig) if "blocking_layout" in open(os.path.join(mig, f)).read())
    assert newest, "a migration teaches price_job and the job class the task"
    # two functions, and a later migration may restate only one of them
    price = [f for f in newest if "price_job" in open(os.path.join(mig, f)).read()]
    text = open(os.path.join(mig, price[-1])).read()
    # price_job is edited in place from its live text, so the name appears with SQL's doubled quotes
    assert "''redraw_panels'',''blocking_layout'') then" in text
    job_class = [f for f in sorted(os.listdir(mig))
                 if "function _executor_job_gpu" in open(os.path.join(mig, f)).read()]
    assert "'extract_lore', 'blocking_layout')" in open(os.path.join(mig, job_class[-1])).read()


# ---- a blocking frame reaching a panel ---------------------------------------------------------

def test_blocking_frames_are_staged_only_for_the_measured_families(monkeypatch):
    from handlers import images
    monkeypatch.setattr(images, "_hosted_row", lambda m: None)
    b = {"asset_id": "a1", "key": "k"}
    assert images._blocking_for({"blocking": b}, "h3img", "minimax-h3-image") == b
    assert images._blocking_for({"blocking": b}, "krea2", "krea2") is None
    assert images._blocking_for({"blocking": b, "mode": "edit"}, "h3img", "minimax-h3-image") is None
    assert images._blocking_for({}, "h3img", "minimax-h3-image") is None
    assert images._blocking_for({"blocking": b}, "atlas-nano-banana-3", "atlas-nano-banana-3") == b
    monkeypatch.setattr(images, "_hosted_row", lambda m: {"provider": "openai"})
    assert images._blocking_for({"blocking": b}, "gpt-image-2.6-flare", "gpt-image-2.6-flare") == b


def _panel_spec(**over):
    s = {"kind": "panel", "style": "anime", "camera": "a medium shot", "action": "Aiko braces",
         "cast": [{"name": "Aiko", "identity": "a woman"}], "refs": ["Aiko's turnaround"]}
    s.update(over)
    return s


def test_h3_image_leads_with_the_frame_and_names_every_picture():
    spec = _panel_spec(blocking={"key": "the blue figure is Aiko."}, refs=[IP.BLOCKING_LABEL, "Aiko's turnaround"],
                       plate="alt_angle")
    p = IP.compose(spec, "h3img")
    assert p.startswith(f"<Picture 1> is {IP.BLOCKING_LABEL}. {IP.BLOCKED_USE} the blue figure is Aiko.")
    assert "<Picture 2> is Aiko's turnaround" in p
    assert "follow <Picture 1>" in p
    # the frame is the camera: no camera of its own in words, and no move-the-camera imperative
    assert "medium" not in p and IP.PLATE_MOVE not in p
    # who each person is and what they wear rides in words, since a face sheet shows no costume
    assert "Aiko: a woman." in p
    plain = IP.compose(_panel_spec(), "h3img")
    assert "take the framing from this description" in plain


def test_a_blocked_panel_keeps_the_whole_action_and_drops_the_word_cap():
    long = ("Oru-Tessek's blade-limb snaps up the stair in one curved sweep, its hooked tip catching the rope "
            "on Aiko's shoulder. It hauls her off her feet and she lands hard on the wet top step.")
    p = IP.compose(_panel_spec(action=long, blocking={"key": "K."}), "h3img")
    assert "she lands hard on the wet top step." in p
    assert "she lands hard on the wet top step" not in IP.compose(_panel_spec(action=long), "h3img")


def test_a_prose_family_gets_the_blocking_first_prompt_and_nothing_changes_without_one():
    p = IP.compose(_panel_spec(blocking={"key": "K."}), "openai")
    assert p.startswith(f"Image 1 is {IP.BLOCKING_LABEL}. {IP.BLOCKED_USE} K. {IP.BLOCKED_SKIP}")
    assert "image 2 is Aiko's turnaround" in p
    assert IP.compose(_panel_spec(), "openai") == IP.compose(_panel_spec(blocking=None), "openai")
    # a family that is not a sentence reader keeps its own format
    assert not IP.compose(_panel_spec(blocking={"key": "K."}), "krea2").startswith("Image 1")


def test_a_loose_prop_in_the_shot_is_a_legal_subject():
    raw = _layout(3)
    raw["shots"][2]["props"] = [{"item": "rope", "at": [0.6, 12.1, 21.9]}]
    raw["shots"][2]["camera"] = {"subject": "rope", "size": "insert"}
    issues = L3.layout_issues(raw, BEATS, NAMES)
    assert not any("rope" in x for x in issues)
    raw["shots"][1]["camera"] = {"subject": "rope", "size": "insert"}
    assert any("Shot 2" in x and "rope" in x for x in L3.layout_issues(raw, BEATS, NAMES)), "only in the shot that has it"
