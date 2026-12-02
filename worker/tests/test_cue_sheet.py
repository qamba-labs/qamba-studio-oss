"""The cue sheet: derivation, remapping, edits, the cut's clock, ducking,
jobs, placement and the structural mix checks. All pure — the I/O half is
test_cue_io.py."""
import copy

import cue_sheet as CS

NOW = "2026-09-23T00:00:00Z"


def board():
    """Three scenes: a talking scene with an effect, a withheld scene, a
    closing scene. Two environments, one of them with a sound."""
    scenes = [
        {"id": "sc1", "idx": 0, "slug": "ARRIVAL", "duration_ms": 9000,
         "environment_id": "env1", "meta": {"purpose": "she walks in"}},
        {"id": "sc2", "idx": 1, "slug": "SILENCE", "duration_ms": 4000,
         "environment_id": "env2", "meta": {"purpose": "the pause"}},
        {"id": "sc3", "idx": 2, "slug": "EXIT", "duration_ms": 6000,
         "environment_id": "env1", "meta": {"purpose": "she leaves"}},
    ]
    beats = {
        "sc1": [
            {"id": "b1aaaaaa-1", "idx": 0, "duration_ms": 4000,
             "dialogue": [{"speaker": "Mara", "line": "I came back for the watch"}],
             "sfx": "door creaks open, bell rings"},
            {"id": "b2bbbbbb-2", "idx": 1, "duration_ms": 5000, "dialogue": [], "sfx": ""},
        ],
        "sc2": [{"id": "b3cccccc-3", "idx": 0, "duration_ms": 4000, "dialogue": [], "sfx": ""}],
        "sc3": [{"id": "b4dddddd-4", "idx": 0, "duration_ms": 6000,
                 "dialogue": [{"speaker": "Tam", "line": "Goodbye then"}], "sfx": "rain"}],
    }
    score = {"idiom": "chamber noir", "bpm": 72, "key_scale": "D minor",
             "instruments": ["felted piano", "bowed vibraphone"],
             "motif": "a falling minor third for the watch",
             "cues": [{"scene": "ARRIVAL", "intent": "curious", "intensity": 2},
                      {"scene": "SILENCE", "intent": "withhold", "intensity": 0},
                      {"scene": "EXIT", "intent": "release", "intensity": 4}]}
    envs = {"env1": {"name": "Shop", "sound": "ticking clocks, distant traffic"},
            "env2": {"name": "Street", "sound": ""}}
    blocks = [
        {"id": "blk1", "t_start_ms": 0, "t_end_ms": 9000, "scene_ids": ["sc1"],
         "beat_ids": ["b1aaaaaa-1", "b2bbbbbb-2"], "audio_mode": "native", "params": {}},
        {"id": "blk2", "t_start_ms": 9000, "t_end_ms": 13000, "scene_ids": ["sc2"],
         "beat_ids": ["b3cccccc-3"], "audio_mode": "native", "params": {}},
        {"id": "blk3", "t_start_ms": 13000, "t_end_ms": 19000, "scene_ids": ["sc3"],
         "beat_ids": ["b4dddddd-4"], "audio_mode": "native", "params": {}},
    ]
    return {"scenes": scenes, "beats": beats, "score": score, "environments": envs,
            "soundscape": "", "blocks": blocks, "master": None}


def by_id(sheet):
    return {c["id"]: c for c in sheet["cues"]}


# ---------------------------------------------------------------- derive ---

def test_derive_writes_a_cue_per_scene_and_intentional_silence():
    s = CS.derive(board(), now=NOW)
    c = by_id(s)
    assert c["mu-ARRIVAL"]["kind"] == "music" and c["mu-ARRIVAL"]["intensity"] == 2
    assert (c["mu-ARRIVAL"]["start_ms"], c["mu-ARRIVAL"]["end_ms"]) == (0, 9000)
    # 0 is a decision, not an absence
    assert c["mu-SILENCE"]["kind"] == "silence" and c["mu-SILENCE"]["status"] == "silent"
    assert c["mu-SILENCE"]["backend"] is None
    assert (c["mu-EXIT"]["start_ms"], c["mu-EXIT"]["end_ms"]) == (13000, 19000)
    # into silence and into the end both ring out
    assert c["mu-ARRIVAL"]["transition"] == "ring_out"
    assert c["mu-EXIT"]["transition"] == "ring_out"
    assert c["mu-ARRIVAL"]["backend"] == "ace-step"


def test_native_audio_is_kept_by_default_so_nothing_is_rendered_twice():
    c = by_id(CS.derive(board(), now=NOW))
    am = c["am-ARRIVAL"]
    assert am["native_audio_policy"] == "keep" and am["status"] == "native"
    assert am["purpose"].startswith("ticking clocks")
    assert "am-SILENCE" not in c          # no sound described, no ambience cue
    fx = [x for x in c.values() if x["kind"] == "sfx"]
    assert [x["beat_id"] for x in fx] == ["b1aaaaaa-1", "b4dddddd-4"]
    assert all(x["status"] == "native" for x in fx)


def test_a_spine_audiolocked_scene_is_sweetened():
    b = board()
    b["blocks"][0].update(audio_mode="locked",
                          params={"locked_kind": "dialogue", "dialogue_audio": "locked"})
    c = by_id(CS.derive(b, now=NOW))
    assert c["am-ARRIVAL"]["native_audio_policy"] == "sweeten"
    assert c["am-ARRIVAL"]["status"] == "planned"
    # the reference path (the default) generates its own room: keep
    b["blocks"][0]["params"]["dialogue_audio"] = "ref"
    assert by_id(CS.derive(b, now=NOW))["am-ARRIVAL"]["native_audio_policy"] == "keep"


def test_a_locked_scene_with_its_own_effects_bed_is_kept_not_sweetened():
    """The default dialogue mode lays a voice-stripped MMAudio bed under a
    locked take (dialogue_bed.py): the room is already in the take, and an
    ambience cue on top would be a second one."""
    b = board()
    b["blocks"][0].update(audio_mode="locked",
                          params={"locked_kind": "dialogue", "dialogue_audio": "locked",
                                  "dialogue_bed": "mmaudio"})
    c = by_id(CS.derive(b, now=NOW))
    assert c["am-ARRIVAL"]["native_audio_policy"] == "keep"
    assert c["am-ARRIVAL"]["status"] == "native"
    # a scene one un-bedded locked block still touches is sweetened
    b["blocks"][1].update(audio_mode="locked", scene_ids=["sc1"],
                          params={"locked_kind": "dialogue", "dialogue_audio": "locked"})
    assert by_id(CS.derive(b, now=NOW))["am-ARRIVAL"]["native_audio_policy"] == "sweeten"


def test_a_locked_music_video_gets_the_master_and_no_per_scene_music():
    b = board()
    b["master"] = {"asset_id": "master-1", "locked": True}
    c = by_id(CS.derive(b, now=NOW))
    assert "mu-ARRIVAL" not in c
    m = c["mu-MASTER"]
    assert m["backend"] == "import" and m["asset_id"] == "master-1" and m["locked"]


def test_themes_come_from_the_score_and_user_themes_survive():
    s = CS.derive(board(), now=NOW)
    main = s["themes"][0]
    assert main["id"] == "main" and main["bpm"] == 72 and main["key"] == "D minor"
    themes, err = CS.upsert_theme(s["themes"], {"id": "watch", "name": "The watch",
                                                "bpm": 60, "key": "A minor"})
    assert err is None
    s2 = CS.derive(board(), {"themes": themes, "cues": s["cues"]}, now=NOW)
    assert [t["id"] for t in s2["themes"]] == ["main", "watch"]


# ------------------------------------------------------------- re-derive ---

def retimed(b):
    b = copy.deepcopy(b)
    b["beats"]["sc1"][0]["duration_ms"] = 6000        # ARRIVAL grows 2s
    for bl in b["blocks"]:
        if bl["id"] != "blk1":
            bl["t_start_ms"] += 2000
            bl["t_end_ms"] += 2000
    b["blocks"][0]["t_end_ms"] = 11000
    return b


def test_rederive_moves_untouched_cues_and_keeps_decisions():
    s = CS.derive(board(), now=NOW)
    exit_cue = by_id(s)["mu-EXIT"]
    edited, err = CS.apply_patch(exit_cue, {"purpose": "a last look back",
                                            "start_ms": 14000}, by="user", now=NOW)
    assert not err and edited["source"] == "user"
    cues = [edited if c["id"] == "mu-EXIT" else c for c in s["cues"]]
    s2 = CS.derive(retimed(board()), {"cues": cues, "themes": s["themes"]}, now=NOW)
    c = by_id(s2)
    assert (c["mu-ARRIVAL"]["start_ms"], c["mu-ARRIVAL"]["end_ms"]) == (0, 11000)
    # the user's cue kept its words and moved WITH its scene (+2s)
    assert c["mu-EXIT"]["purpose"] == "a last look back"
    assert c["mu-EXIT"]["start_ms"] == 16000 and c["mu-EXIT"]["source"] == "user"


def test_a_rendered_cue_whose_scene_changed_length_is_flagged_not_discarded():
    s = CS.derive(board(), now=NOW)
    for c in s["cues"]:
        if c["id"] == "mu-ARRIVAL":
            c.update(asset_id="a1", status="rendered")
    s2 = CS.derive(retimed(board()), s, now=NOW)
    c = by_id(s2)["mu-ARRIVAL"]
    assert c["asset_id"] == "a1" and c["status"] == "rendered"
    assert "11.0s" in c["needs_review"]


def test_a_removed_scene_drops_plain_cues_and_flags_paid_ones():
    s = CS.derive(board(), now=NOW)
    for c in s["cues"]:
        if c["id"] == "mu-EXIT":
            c.update(asset_id="a3", status="rendered")
    b = board()
    b["scenes"] = b["scenes"][:2]
    s2 = CS.derive(b, s, now=NOW)
    c = by_id(s2)
    assert "am-EXIT" not in c
    assert c["mu-EXIT"]["asset_id"] == "a3"
    assert "no longer" in c["mu-EXIT"]["needs_review"]


# ----------------------------------------------------------------- edits ---

def test_intensity_zero_is_silence_and_back():
    s = CS.derive(board(), now=NOW)
    c = by_id(s)["mu-ARRIVAL"]
    c2, err = CS.apply_patch(c, {"intensity": 0}, now=NOW)
    assert not err and c2["kind"] == "silence" and c2["status"] == "silent"
    c3, _ = CS.apply_patch(c2, {"intensity": 3}, now=NOW)
    assert c3["kind"] == "music" and c3["status"] == "planned" and c3["backend"] == "ace-step"


def test_policy_moves_status_and_bad_enums_are_refused():
    c = by_id(CS.derive(board(), now=NOW))["am-ARRIVAL"]
    c2, _ = CS.apply_patch(c, {"native_audio_policy": "sweeten"}, now=NOW)
    assert c2["status"] == "planned"
    c3, _ = CS.apply_patch(c2, {"native_audio_policy": "keep"}, now=NOW)
    assert c3["status"] == "native"
    _, err = CS.apply_patch(c, {"transition": "wipe"}, now=NOW)
    assert err and "transition" in err[0]
    # the retired placeholder id maps onto the real (local-only) backend
    y, _ = CS.apply_patch(c2, {"backend": "yue2-eval"}, now=NOW)
    assert y["backend"] == "yue2" and y["status"] == "planned"


def test_history_is_bounded_and_reviewed_clears_the_flag():
    c = by_id(CS.derive(board(), now=NOW))["mu-ARRIVAL"]
    for i in range(20):
        c, _ = CS.apply_patch(c, {"purpose": "take %d" % i}, now=NOW)
    assert len(c["history"]) == CS.HISTORY_KEEP
    c["needs_review"] = "check me"
    c2, _ = CS.apply_patch(c, {"reviewed": True}, now=NOW)
    assert c2["needs_review"] is None


def test_new_cue_needs_a_window():
    c, err = CS.new_cue({"kind": "sfx", "purpose": "thunder"}, now=NOW)
    assert err
    c, err = CS.new_cue({"kind": "sfx", "purpose": "thunder", "start_ms": 1000,
                         "end_ms": 3000}, now=NOW, existing_ids=["u-fx-1"])
    assert not err and c["id"] == "u-fx-2" and c["native_audio_policy"] == "sweeten"


# ------------------------------------------------------------- the cut -----

def cut_tracks():
    return [{"id": "v1", "kind": "video", "idx": 0, "name": "V1", "gain_db": 0},
            {"id": "a1", "kind": "audio", "idx": 0, "name": "A1", "gain_db": 0}]


def pics(trim_in=0):
    return [
        {"id": "p1", "track_id": "v1", "block_id": "blk1", "asset_id": "t1",
         "t_start_ms": 0, "duration_ms": 9000 - trim_in, "in_ms": trim_in, "ops": []},
        {"id": "p2", "track_id": "v1", "block_id": "blk2", "asset_id": "t2",
         "t_start_ms": 9000 - trim_in, "duration_ms": 4000, "in_ms": 0, "ops": []},
        {"id": "p3", "track_id": "v1", "block_id": "blk3", "asset_id": "t3",
         "t_start_ms": 13000 - trim_in, "duration_ms": 6000, "in_ms": 0, "ops": []},
    ]


def test_resolve_edit_follows_a_head_trim():
    b = board()
    s = CS.derive(b, now=NOW)
    pictures = CS.pictures_of(cut_tracks(), pics(trim_in=1000))
    cues = by_id({"cues": CS.resolve_edit(s["cues"], pictures, b["blocks"])})
    assert (cues["mu-ARRIVAL"]["edit_start_ms"], cues["mu-ARRIVAL"]["edit_end_ms"]) == (0, 8000)
    assert (cues["mu-EXIT"]["edit_start_ms"], cues["mu-EXIT"]["edit_end_ms"]) == (12000, 18000)


def test_resolve_edit_refuses_to_stretch_across_a_reorder():
    b = board()
    s = CS.derive(b, now=NOW)
    p = pics()
    p[0]["t_start_ms"], p[2]["t_start_ms"] = 10000, 0      # EXIT first
    p[1]["t_start_ms"] = 6000
    wide = {"id": "w", "kind": "music", "start_ms": 0, "end_ms": 19000}
    out = CS.resolve_edit(s["cues"] + [wide], CS.pictures_of(cut_tracks(), p), b["blocks"])
    assert by_id({"cues": out})["w"]["edit_note"] == "split or re-ordered on this cut"
    gone = CS.resolve_edit(s["cues"], [], b["blocks"])
    assert all(c["edit_start_ms"] is None for c in gone)


# ---------------------------------------------------------------- ducking ---

def test_speech_estimate_and_ducking():
    b = board()
    clock = CS.plan_clock(b["scenes"], b["beats"])
    per_block = CS.block_speech(b["blocks"], None, {}, clock)
    assert per_block["blk1"][0]["source"] == "estimate"
    pictures = CS.pictures_of(cut_tracks(), pics())
    spans = CS.speech_spans(pictures, per_block)
    assert spans[0]["t0_ms"] == 250 and spans[0]["t1_ms"] == 250 + 3500
    pts = CS.duck_points(spans, base_db=-2.0)
    # 250ms in, a 120ms attack: down from the fader at 130, fully ducked at 250
    assert pts[0] == {"t_ms": 130, "gain_db": -2.0}
    assert pts[1] == {"t_ms": 250, "gain_db": -12.0}
    assert all(pts[i]["t_ms"] < pts[i + 1]["t_ms"] for i in range(len(pts) - 1))
    assert pts[-1]["gain_db"] == -2.0


def test_measured_speech_wins_over_the_estimate():
    b = board()
    clock = CS.plan_clock(b["scenes"], b["beats"])
    tr = {"blk1": [{"t0": 1.0, "t1": 2.5, "speaker": "Mara"}]}
    spine = [{"t0_ms": 13200, "t1_ms": 14000, "speaker": "Tam"}]
    per = CS.block_speech(b["blocks"], spine, tr, clock)
    assert per["blk1"] == [{"t0_ms": 1000, "t1_ms": 2500, "speaker": "Mara",
                            "source": "transcript"}]
    assert per["blk3"][0]["source"] == "spine" and per["blk3"][0]["t0_ms"] == 200


def test_ducking_merges_until_it_fits_the_point_budget():
    spans = [{"t0_ms": i * 3000, "t1_ms": i * 3000 + 1000} for i in range(60)]
    pts = CS.duck_points(spans, base_db=0.0, max_points=64)
    assert len(pts) <= 64
    pts2 = CS.duck_points(spans, base_db=0.0, merge_gap_ms=100, max_points=400)
    assert len(pts2) > len(pts)
    assert all(-30.0 <= p["gain_db"] <= 6.0 for p in pts)


# ------------------------------------------------------------------ jobs ---

def test_a_music_job_is_exact_length_with_its_theme_and_a_late_bound_target():
    s = CS.derive(board(), now=NOW)
    cue = by_id(s)["mu-EXIT"]
    row, note = CS.cue_job(s, cue, storyboard_id="sb1", project_id="pr1")
    p = row["payload"]
    assert row["kind"] == "music_gen" and row["lane"] == "gpu"
    assert p["model_key"] == "acestep-1.5" and p["instrumental"] is True
    # its window + ring-out tail, rendered with ACE-Step's ending headroom
    assert p["duration_ms"] == CS.render_ms("ace-step", 6000 + CS.RING_OUT_MS)
    assert p["duration_ms"] >= 6000 + CS.RING_OUT_MS + CS.ACE_HEADROOM_MIN_MS
    assert p["bpm"] == 72 and p["key_scale"] == "D minor"
    assert p["target"] == {"storyboard_id": "sb1", "cue_id": "mu-EXIT"}
    assert "chamber noir" in p["prompt"] and "instrumental" in p["prompt"]
    other = by_id(s)["mu-ARRIVAL"]
    assert CS.cue_job(s, other, storyboard_id="sb1")[0]["payload"]["seed"] == p["seed"]


def test_jobs_refuse_what_cannot_ship():
    s = CS.derive(board(), now=NOW)
    c = by_id(s)
    assert CS.cue_job(s, c["mu-SILENCE"], storyboard_id="x")[0] is None
    assert "keep" in CS.cue_job(s, c["am-ARRIVAL"], storyboard_id="x")[1]
    y, _ = CS.apply_patch(c["mu-EXIT"], {"backend": "yue2"}, now=NOW)
    row, why = CS.cue_job(s, y, storyboard_id="x")      # licensed for the cloud
    assert row is not None and row["kind"] == "music_gen", why
    tired = dict(c["mu-EXIT"], attempts=CS.MAX_ATTEMPTS)
    assert CS.cue_job(s, tired, storyboard_id="x")[0] is None


def test_a_cue_longer_than_the_model_is_capped_and_says_so():
    s = CS.derive(board(), now=NOW)
    long = dict(by_id(s)["mu-EXIT"], end_ms=13000 + 400000)
    row, note = CS.cue_job({"cues": [long], "themes": s["themes"]}, long, storyboard_id="x")
    assert row["payload"]["duration_ms"] == 300000 and "at most 300s" in note


def test_render_plan_counts_only_what_needs_rendering():
    s = CS.derive(board(), now=NOW)
    plan = CS.render_plan(s)
    assert [c["id"] for c in plan["cues"]] == ["mu-ARRIVAL", "mu-EXIT"]
    assert plan["est_gpu_s"] > 0 and plan["audio_ms"] == (
        CS.render_ms("ace-step", 9000 + 3000) + CS.render_ms("ace-step", 6000 + 3000))
    asked = CS.render_plan(s, ["am-ARRIVAL", "mu-SILENCE"])
    assert {x["id"] for x in asked["skipped"]} == {"am-ARRIVAL", "mu-SILENCE"}


# ------------------------------------------------------------- placement ---

def placed_sheet():
    b = board()
    b["score"]["cues"][1]["intensity"] = 3          # no silence: two adjacent music cues
    s = CS.derive(b, now=NOW)
    for c in s["cues"]:
        if c["kind"] == "music":
            c.update(asset_id="as-" + c["id"], status="rendered")
    pictures = CS.pictures_of(cut_tracks(), pics())
    s["cues"] = CS.resolve_edit(s["cues"], pictures, b["blocks"])
    return s, b


def cut_of(extra_clips=(), tracks=None):
    assets = {"as-mu-ARRIVAL": {"duration_ms": 20000}, "as-mu-SILENCE": {"duration_ms": 20000},
              "as-mu-EXIT": {"duration_ms": 20000}}
    return {"tracks": tracks or cut_tracks(), "clips": pics() + list(extra_clips),
            "assets": assets, "speech": [{"t0_ms": 500, "t1_ms": 3000}]}


def test_placement_detaches_dialogue_and_checkerboards_crossfades():
    s, _b = placed_sheet()
    plan = CS.placement_plan(s, cut_of())
    assert plan["detach"] == ["p1", "p2", "p3"]
    roles = [(l["role"], l["slot"]) for l in plan["lanes"]]
    assert ("dialogue", 0) in roles and ("music", 0) in roles and ("music", 1) in roles
    ins = {i["id"]: i for i in plan["insert"]}
    a, b2 = ins["mu-ARRIVAL"]["clip"], ins["mu-SILENCE"]["clip"]
    # overlapping by one crossfade, on two lanes
    assert a["t_start_ms"] + a["duration_ms"] - b2["t_start_ms"] == CS.CROSSFADE_MS
    assert ins["mu-ARRIVAL"]["slot"] != ins["mu-SILENCE"]["slot"]
    assert a["ops"][0]["out_ms"] == CS.CROSSFADE_MS and b2["ops"][0]["in_ms"] == CS.CROSSFADE_MS
    assert a["gain_db"] == CS.cue_gain_db(s["cues"][0])
    auto = [x for x in plan["automation"] if x["role"] == "music"]
    assert auto and auto[0]["duck_under"] == "dialogue" and auto[0]["points"]


def test_a_hand_edited_clip_is_kept_and_a_deleted_one_is_not_put_back():
    s, _b = placed_sheet()
    for c in s["cues"]:
        if c["id"] == "mu-ARRIVAL":
            c["placement"] = {"clip_id": "cx", "geom": {"t_start_ms": 0, "duration_ms": 10000,
                              "in_ms": 0, "gain_db": -19.0, "fade_in_ms": 1500,
                              "fade_out_ms": 2000, "track_id": "a1"}}
        if c["id"] == "mu-EXIT":
            c["placement"] = {"clip_id": "gone", "geom": {}}
    moved = {"id": "cx", "track_id": "a1", "asset_id": "as-mu-ARRIVAL", "t_start_ms": 400,
             "duration_ms": 10000, "in_ms": 0, "gain_db": -19, "ops": [
                 {"op": "fade", "in_ms": 1500, "out_ms": 2000}]}
    plan = CS.placement_plan(s, cut_of([moved]))
    assert any(k["id"] == "mu-ARRIVAL" for k in plan["keep"])
    assert any(k["id"] == "mu-EXIT" and "deleted" in k["why"] for k in plan["skipped"])
    forced = CS.placement_plan(s, cut_of([moved]), {"force": True})
    assert any(u["id"] == "mu-ARRIVAL" for u in forced["update"])


def _placed_on(s, timeline_id):
    """Every music cue recorded as placed on another cut, the way apply_placement writes it."""
    for c in s["cues"]:
        if c["kind"] == "music" and c.get("asset_id"):
            CS.set_placement(c, timeline_id, f"{timeline_id}-{c['id']}",
                             {"t_start_ms": 0, "duration_ms": 1000, "in_ms": 0, "gain_db": 0.0,
                              "fade_in_ms": 0, "fade_out_ms": 0, "track_id": "a1"})


def test_a_cue_placed_on_another_cut_is_placed_on_this_one_too():
    # Undertow EP01: v2's own cut beside Main (v1). Reading Main's record on the new cut called
    # every cue "deleted from the cut by hand" and skipped it — a cut with no music.
    s, _b = placed_sheet()
    _placed_on(s, "MAIN")
    plan = CS.placement_plan(s, dict(cut_of(), timeline_id="V2"))
    music = {c["id"] for c in s["cues"] if c["kind"] == "music" and c.get("asset_id")}
    assert {i["id"] for i in plan["insert"]} == music
    assert not plan["update"] and not any("deleted" in k["why"] for k in plan["skipped"])


def test_placing_on_a_second_cut_keeps_the_first_cut_s_record():
    s, _b = placed_sheet()
    cue = next(c for c in s["cues"] if c["kind"] == "music")
    # a sheet from before per-cut records: only the single `placement`, naming Main
    cue["placement"] = {"clip_id": "m1", "timeline_id": "MAIN", "geom": {"t_start_ms": 0}}
    CS.set_placement(cue, "V2", "v1", {"t_start_ms": 5})
    assert cue["placement"]["clip_id"] == "v1"
    assert cue["placements"]["MAIN"]["clip_id"] == "m1" and cue["placements"]["V2"]["clip_id"] == "v1"
    assert CS.placement_on(cue, "MAIN")["clip_id"] == "m1"
    assert CS.placement_on(cue, "V2")["clip_id"] == "v1"
    assert CS.placement_on(cue, "OTHER") == {}
    # a cut built without an id (and a record without one) reads the single placement, as before
    assert CS.placement_on(cue)["clip_id"] == "v1"
    assert CS.placement_on({"placement": {"clip_id": "x"}}, "ANY")["clip_id"] == "x"


def test_re_placing_on_the_first_cut_does_not_duplicate_its_music():
    s, _b = placed_sheet()
    first = CS.placement_plan(s, dict(cut_of(), timeline_id="MAIN"))
    clips = []
    for ins in first["insert"]:
        clip = dict(ins["clip"], id="main-" + ins["id"], track_id="a1")
        clips.append(clip)
        CS.set_placement(next(c for c in s["cues"] if c["id"] == ins["id"]), "MAIN", clip["id"],
                         CS._geom(clip))
    _placed_on(s, "V2")                                   # then placed on the new cut
    again = CS.placement_plan(s, dict(cut_of(clips), timeline_id="MAIN"))
    assert not again["insert"]                            # its clips are found, not re-laid
    assert not any("deleted" in k["why"] for k in again["skipped"])


def test_the_mix_check_does_not_call_another_cut_s_cue_removed():
    s, _b = placed_sheet()
    _placed_on(s, "MAIN")
    issues = CS.check_mix(s, dict(cut_of(), timeline_id="V2"))
    assert not any(i["code"] == "CUE_REMOVED" for i in issues)
    legacy = CS.check_mix(s, dict(cut_of(), timeline_id="MAIN"))   # on Main its clips ARE gone
    assert any(i["code"] == "CUE_REMOVED" for i in legacy)


def test_lane_roles_read_names_then_contents():
    assert CS.lane_role({"id": "t", "kind": "audio", "name": "Music 2"}) == "music"
    assert CS.lane_role({"id": "t", "kind": "audio", "name": "Dialogue"}) == "dialogue"
    assert CS.lane_role({"id": "t", "kind": "audio", "name": "A1", "role": "sfx"}) == "sfx"
    clips = [{"track_id": "t", "asset_id": "m"}]
    assets = {"m": {"meta": {"kind_hint": "music"}}}
    assert CS.lane_role({"id": "t", "kind": "audio", "name": "A1"}, clips, assets) == "music"
    assert CS.lane_role({"id": "t", "kind": "audio", "name": "A1"}) is None
    assert CS.stem_of(None) == "effects" and CS.stem_of("picture") == "dialogue"


# ---------------------------------------------------------------- checks ---

def test_a_solo_left_on_is_reported_not_silently_obeyed():
    """EP01 v2: Music soloed from a listen, the check came back clean, the export was
    music-only. Solo is global, so it must be named with what it silences."""
    tracks = [{"id": "v1", "kind": "video", "name": "V1"},
              {"id": "d", "kind": "audio", "name": "Dialogue"},
              {"id": "m", "kind": "audio", "name": "Music", "solo": True},
              {"id": "x", "kind": "audio", "name": "SFX"},
              {"id": "e", "kind": "audio", "name": "A3"}]           # empty: nothing to silence
    clips = [{"id": "p", "track_id": "v1", "t_start_ms": 0, "duration_ms": 5000, "audio_detached": True},
             {"id": "dl", "track_id": "d", "t_start_ms": 0, "duration_ms": 5000},
             {"id": "mc", "track_id": "m", "t_start_ms": 0, "duration_ms": 9000},
             {"id": "fx", "track_id": "x", "t_start_ms": 1000, "duration_ms": 500}]
    solo = [i for i in CS.check_mix({"cues": []}, {"tracks": tracks, "clips": clips})
            if i["code"] == "SOLO_ACTIVE"]
    assert len(solo) == 1 and solo[0]["severity"] == "high"
    assert "Music soloed" in solo[0]["message"]
    assert "Dialogue, SFX are silent" in solo[0]["message"]      # the detached picture and the empty lane are not named
    assert solo[0]["end_ms"] == 9000
    unsolo = [dict(t, solo=False) for t in tracks]
    assert not [i for i in CS.check_mix({"cues": []}, {"tracks": unsolo, "clips": clips})
                if i["code"] == "SOLO_ACTIVE"]
    only = [t for t in tracks if t["id"] in ("m", "e")]                # soloing the only sound is fine
    assert not [i for i in CS.check_mix({"cues": []}, {"tracks": only, "clips": clips[2:3]})
                if i["code"] == "SOLO_ACTIVE"]


def test_check_mix_catches_doubles_and_drift():
    s, _b = placed_sheet()
    tracks = cut_tracks() + [{"id": "m1", "kind": "audio", "idx": 1, "name": "Music"}]
    score = {"id": "sc", "track_id": "a1", "asset_id": "master", "t_start_ms": 0,
             "duration_ms": 19000, "in_ms": 0, "gain_db": -12, "ops": []}
    cue_clip = {"id": "cc", "track_id": "m1", "asset_id": "as-mu-ARRIVAL",
                "t_start_ms": 0, "duration_ms": 10000, "in_ms": 0, "gain_db": -19, "ops": []}
    dup = {"id": "dd", "track_id": "a1", "asset_id": "t1", "t_start_ms": 0,
           "duration_ms": 9000, "in_ms": 0, "gain_db": 0, "ops": []}
    for c in s["cues"]:
        if c["id"] == "mu-ARRIVAL":
            c["placement"] = {"clip_id": "cc", "geom": CS._geom(cue_clip)}
    assets = {"master": {"meta": {"kind_hint": "music"}}}
    issues = CS.check_mix(s, {"tracks": tracks, "clips": pics() + [score, cue_clip, dup],
                              "assets": assets}, master={"asset_id": "master"})
    codes = {i["code"] for i in issues}
    assert "DOUBLED_MUSIC" in codes and "DOUBLED_DIALOGUE" in codes


def test_a_cue_placed_past_its_renders_silent_head_is_not_drift():
    # Undertow EP01 (2026-09-24): an ACE render opening on 3.3 s of silence was placed ON its
    # scene with in_ms past the quiet stretch, and the check called that -3.2 s of drift.
    s, cue = _one_music_cue(20000, spans=[[0, 3000]])
    clip, _note = CS.cue_clip(s, cue, asset_ms=20000)
    assert clip["in_ms"] > 0                              # the placement skipped the silence
    clip = dict(clip, id="cc", track_id="m1", asset_id=cue["asset_id"])
    cue["placement"] = {"clip_id": "cc", "geom": CS._geom(clip)}
    s["cues"] = [cue if c["id"] == cue["id"] else c for c in s["cues"]]
    tracks = cut_tracks() + [{"id": "m1", "kind": "audio", "idx": 1, "name": "Music"}]
    cut = {"tracks": tracks, "clips": pics() + [clip], "assets": {}}
    assert not [i for i in CS.check_mix(s, cut) if i["code"] == "CUE_DRIFT"]
    # ...and a scene that really moved after the placement still is
    cue["edit_start_ms"] += 2000
    cue["edit_end_ms"] += 2000
    drift = [i for i in CS.check_mix(s, cut) if i["code"] == "CUE_DRIFT"]
    assert drift and "-2.0s" in drift[0]["message"]


def test_check_mix_reports_a_policy_keep_cue_that_was_placed_anyway():
    s = CS.derive(board(), now=NOW)
    tracks = cut_tracks() + [{"id": "am", "kind": "audio", "idx": 1, "name": "Ambience"}]
    clip = {"id": "ac", "track_id": "am", "asset_id": "x", "t_start_ms": 0,
            "duration_ms": 9000, "in_ms": 0, "gain_db": -10, "ops": []}
    for c in s["cues"]:
        if c["id"] == "am-ARRIVAL":
            c["placement"] = {"clip_id": "ac", "geom": CS._geom(clip)}
    issues = CS.check_mix(s, {"tracks": tracks, "clips": pics() + [clip], "assets": {}})
    assert any(i["code"] == "DOUBLED_AMBIENCE" for i in issues)


def test_levels_seat_each_kind_under_the_dialogue():
    # music is placed for the CLEAR (3 LU under the dialogue) and the duck
    # takes it under a line — Undertow's score sat ~17-22 dB under the words
    assert CS.cue_gain_db({"kind": "music", "intensity": 3}) == -13.0
    assert CS.cue_gain_db({"kind": "music", "intensity": 5}) == -9.0
    assert CS.cue_gain_db({"kind": "music", "intensity": 1}) == -19.0
    assert CS.cue_gain_db({"kind": "ambience", "intensity": 3}, -30.0) == -8.0
    assert CS.cue_gain_db({"kind": "silence"}) == 0.0


def test_fnv1a_is_the_reference_value():
    assert CS.fnv1a("abc") == "1a47e90b" and CS.fnv1a("") == "811c9dc5"


# ------------------------------------------------ ACE-Step prompt + length ---
# Measured on Undertow's cold-open cue (2026-09-23): the ACE-Step music ended
# at 29.2 s of a 43.6 s render, the rest silence; mood + production tags moved
# the ending to 38.5 s but not past the window. Hence headroom AND tags.

UNDERTOW_PRODUCTION = ("A 1970s acoustic chamber recording character with close, dry "
                       "microphones, gentle tape saturation, restrained low-end and no "
                       "glossy modern mastering.")


def test_mood_tags_come_from_the_composers_own_words():
    assert CS.mood_tags("A low, slowly pulsing warning grows from sparse tones into "
                        "dread, without resolving.") == ["dread", "ominous", "slow pulse",
                                                          "unresolved"]
    assert CS.mood_tags("Let the tension drain beneath dialogue; a quiet cello line "
                        "turns the numbers into relief.") == ["tension", "relief"]
    assert CS.mood_tags("") == [] and CS.mood_tags(None) == []


def test_production_tags_are_short_and_never_a_negation():
    tags = CS.production_tags(UNDERTOW_PRODUCTION)
    assert tags == ["1970s acoustic chamber recording", "dry microphones",
                    "gentle tape saturation"]
    assert not any("glossy" in t for t in CS.production_tags(
        "no glossy modern mastering, warm tape"))
    assert CS.production_tags("") == []


def test_an_ace_step_prompt_carries_mood_and_production_in_the_vendor_order():
    b = board()
    b["score"] = dict(b["score"], production=UNDERTOW_PRODUCTION)
    s = CS.derive(b, now=NOW)
    cue = dict(by_id(s)["mu-EXIT"], purpose="A cold motionless tone tightens into menace.")
    prompt = CS.cue_prompt(s, cue)
    tags = [t.strip() for t in prompt.split(",")]
    assert tags.index("instrumental") < tags.index("menacing")
    assert "cold" in tags and "tension" in tags
    assert tags.index("menacing") < tags.index("dry microphones")
    assert not any("glossy" in t for t in tags)


def test_only_ace_step_renders_past_its_window():
    assert CS.render_ms("ace-step", 43617) == 43617 + int(43617 * CS.ACE_HEADROOM)
    assert CS.render_ms("ace-step", 6000) == 6000 + CS.ACE_HEADROOM_MIN_MS
    assert CS.render_ms("music3", 43617) == 43617         # a ceiling, not exact
    assert CS.render_ms("stable-audio", 5000) == 5000
    assert CS.render_ms("ace-step", 290000) == CS.BACKENDS["ace-step"]["max_ms"]


# ------------------------------------------------------ quiet stretches ---
# Real `silencedetect` output from Undertow's score (2026-09-23).
BARGE_REPORT = """\
[Parsed_silencedetect_0 @ 0xbef050900] silence_start: 0
[Parsed_silencedetect_0 @ 0xbef050900] silence_end: 3.302229 | silence_duration: 3.302229
[Parsed_silencedetect_0 @ 0xbef050900] silence_start: 163.067292
[Parsed_silencedetect_0 @ 0xbef050900] silence_end: 171.4 | silence_duration: 8.332708
"""


def test_quiet_spans_read_silencedetect_and_close_an_open_ending():
    assert CS.quiet_spans(BARGE_REPORT) == [[0, 3302], [163067, 171400]]
    open_end = "silence_start: 0\nsilence_end: 2.5 | silence_duration: 2.5\nsilence_start: 50.25\n"
    assert CS.quiet_spans(open_end, 58200) == [[0, 2500], [50250, 58200]]
    assert CS.quiet_spans(open_end) == [[0, 2500]]          # no length: not guessed
    assert CS.quiet_spans("") == []


def test_the_music_ends_where_the_quiet_runs_to_the_end_of_the_file():
    assert CS.audible_end([[0, 3302], [163067, 171400]], 171432) == 163067
    assert CS.audible_end([[14898, 16994]], 58200) == 58200


def test_a_cue_opening_on_silence_starts_after_it():
    # BARGE_REUNION: 3.3 s of silence at the head, 127 s window, 171 s render
    assert CS.audible_offset([[0, 3302], [163067, 171400]], 0, 127000, 171432) == \
        3302 - CS.QUIET_PREROLL_MS


def test_an_early_dropout_is_skipped_when_the_rest_still_covers_the_window():
    # DROWNED_LINE_RIDE: quiet 5.3-7.9 s, window 95.2 s, music until 115.1 s
    q = [[5265, 7869], [115135, 128480]]
    assert CS.audible_offset(q, 0, 95200, 128520) == 7869 - CS.QUIET_PREROLL_MS


def test_a_gap_no_start_can_avoid_stays_as_a_break():
    # KESSLER_HOLD: 2.1 s quiet at 14.9 s of a 58.2 s render for a 43.1 s window
    assert CS.audible_offset([[14898, 16994]], 0, 43100, 58200) == 0


def test_an_offset_never_starts_before_the_clips_own_in_point():
    assert CS.audible_offset([[0, 3302]], 5000, 20000, 60000) == 5000


def _one_music_cue(asset_ms, quiet_asset="as-mu-ARRIVAL", spans=None):
    s, _b = placed_sheet()
    cue = dict(by_id(s)["mu-ARRIVAL"], asset_ms=asset_ms)
    if spans is not None:
        cue["quiet"] = {"asset_id": quiet_asset, "spans": spans}
    return s, cue


def test_cue_clip_starts_past_a_measured_silent_head():
    s, cue = _one_music_cue(20000, spans=[[0, 2500]])
    clip, note = CS.cue_clip(s, cue, asset_ms=20000)
    assert clip["in_ms"] == 2500 - CS.QUIET_PREROLL_MS
    assert clip["out_ms"] == clip["in_ms"] + clip["duration_ms"]
    assert "past a quiet stretch" in note


def test_a_measurement_of_an_earlier_render_is_not_used():
    s, cue = _one_music_cue(20000, quiet_asset="as-older-render", spans=[[0, 2500]])
    clip, _note = CS.cue_clip(s, cue, asset_ms=20000)
    assert clip["in_ms"] == 0


def test_music_that_ends_early_is_reported_short_even_when_the_file_is_long():
    s, cue = _one_music_cue(20000, spans=[[6000, 20000]])
    clip, note = CS.cue_clip(s, cue, asset_ms=20000)
    assert clip["duration_ms"] == 6000 and "short of its window" in note


def test_a_cue_not_yet_on_the_cut_is_sized_by_its_own_render_length():
    s, _b = placed_sheet()
    for c in s["cues"]:
        if c["id"] == "mu-ARRIVAL":
            c["asset_ms"] = 5000
    cut = cut_of()
    cut["assets"] = {}                       # nothing placed yet: no asset rows
    ins = {i["id"]: i for i in CS.placement_plan(s, cut)["insert"]}
    assert ins["mu-ARRIVAL"]["clip"]["duration_ms"] == 5000


# ------------------------------------------------------ dialogue levelling ---

def test_dialogue_gain_seats_the_speech_at_the_reference():
    assert CS.dialogue_gain_db({"speech_lufs": -29.6}) == 6.5   # b131, 9 dB under the median
    assert CS.dialogue_gain_db({"speech_lufs": -23.0}) == 0.0
    assert CS.dialogue_gain_db({"speech_lufs": -14.2}) == -9.0
    # bounded both ways, and never by the whole-take reading alone
    assert CS.dialogue_gain_db({"speech_lufs": -50.0}) == CS.DIALOGUE_GAIN_MAX
    assert CS.dialogue_gain_db({"speech_lufs": 0.0}) == CS.DIALOGUE_GAIN_MIN
    assert CS.dialogue_gain_db({"integrated_lufs": -32.2}) is None
    assert CS.dialogue_gain_db(None) is None


def test_detached_dialogue_clips_are_levelled_by_the_take_they_play():
    tracks = [{"id": "v1", "kind": "video", "idx": 0, "name": "V1"}]
    clips = [{"id": "c1", "track_id": "v1", "block_id": "b1", "asset_id": "a1",
              "t_start_ms": 0, "duration_ms": 5000},
             {"id": "c2", "track_id": "v1", "block_id": "b2", "asset_id": "a2",
              "t_start_ms": 5000, "duration_ms": 5000},
             {"id": "c3", "track_id": "v1", "block_id": "b3", "asset_id": "a3",
              "t_start_ms": 10000, "duration_ms": 5000}]
    cut = {"tracks": tracks, "clips": clips, "assets": {}, "blocks": [],
           "levels": {"a1": {"speech_lufs": -29.0}, "a2": {"speech_lufs": -23.1},
                      "a3": {"integrated_lufs": -30.0}}}
    plan = CS.placement_plan({"cues": []}, cut, {"duck": False})
    assert plan["detach"] == ["c1", "c2", "c3"]
    assert plan["detach_gain"] == {"c1": 6.0}          # a2 is already there; a3 unmeasured
    assert any("never measured" in n for n in plan["notes"])


# ------------------------------------------- duck to a target (Maestro review) ---

def test_music_ducks_to_a_target_by_its_own_margin():
    # clear level -26 + intensity: a quiet bed barely moves, a full cue ducks hard,
    # and every one lands near -35 LUFS under a line (DIALOGUE_REF - UNDER_SPEECH_LU)
    depths = {i: CS.duck_depth_db({"kind": "music", "intensity": i}, -18.0) for i in range(1, 6)}
    assert depths == {1: 3.0, 2: 6.0, 3: 9.0, 4: 11.0, 5: 13.0}
    for i, d in depths.items():
        clear = CS.cue_clear_lufs({"kind": "music", "intensity": i}, -18.0)
        assert abs((clear - d) - (CS.DIALOGUE_REF_LUFS - CS.UNDER_SPEECH_LU)) < 0.26
    # never a boost, never past the cap
    assert CS.duck_depth_db({"kind": "music", "intensity": 0}, -18.0) == 0.0


def test_a_lane_ducks_only_under_speech_it_plays_over():
    speech = [{"t0_ms": 1000, "t1_ms": 2000}, {"t0_ms": 30000, "t1_ms": 31000},
              {"t0_ms": 60000, "t1_ms": 61000}]
    plays = [(0, 10000, 3.0), (55000, 70000, 13.0)]
    win = CS.lane_speech(speech, plays, default_depth=10.0)
    assert [(w["t0_ms"], w["depth_db"]) for w in win] == [(1000, 3.0), (60000, 13.0)]
    # a hand-placed clip on the lane still plays, at the default depth
    hand = [{"t_start_ms": 29000, "duration_ms": 5000}]
    win2 = CS.lane_speech(speech, plays, hand, default_depth=10.0)
    assert [(w["t0_ms"], w["depth_db"]) for w in win2] == [(1000, 3.0), (30000, 10.0),
                                                           (60000, 13.0)]
    # a line that starts inside the release of a cue still ducks it
    near = CS.lane_speech([{"t0_ms": 10200, "t1_ms": 11000}], plays, default_depth=10.0)
    assert near and near[0]["depth_db"] == 3.0


def test_windows_carry_their_own_depth_and_a_merge_takes_the_deepest():
    pts = CS.duck_automation([{"t0_ms": 2000, "t1_ms": 3000, "depth_db": 3.0},
                              {"t0_ms": 9000, "t1_ms": 10000, "depth_db": 13.0}])
    assert min(p["gain_db"] for p in pts if p["t_ms"] < 5000) == -3.0
    assert min(p["gain_db"] for p in pts if p["t_ms"] > 5000) == -13.0
    merged = CS.duck_automation([{"t0_ms": 2000, "t1_ms": 3000, "depth_db": 3.0},
                                 {"t0_ms": 3100, "t1_ms": 4000, "depth_db": 9.0}])
    assert min(p["gain_db"] for p in merged) == -9.0 and len(merged) == 4


def test_a_measurement_of_another_render_is_not_the_cues_loudness():
    cue = {"asset_id": "new", "provenance": {"lufs": -18.0, "asset_id": "old"}}
    assert CS.cue_lufs(cue) is None
    assert CS.cue_lufs({"asset_id": "a", "provenance": {"lufs": -18.0, "asset_id": "a"}}) == -18.0
    assert CS.cue_lufs({"asset_id": "a", "provenance": {"lufs": -18.0}}) == -18.0
    assert CS.cue_lufs({"asset_id": "a"}) is None


def test_placement_ducks_each_music_lane_under_its_own_speech():
    s, _b = placed_sheet()
    cut = cut_of()
    cut["speech"] = [{"t0_ms": 500, "t1_ms": 3000}, {"t0_ms": 900000, "t1_ms": 901000}]
    plan = CS.placement_plan(s, cut)
    auto = [x for x in plan["automation"] if x["role"] == "music"]
    assert auto
    for a in auto:
        # the line 15 minutes in is past every cue: no lane is ducked there
        assert all(p["t_ms"] < 800000 for p in a["points"])


def test_delivery_moves_the_dialogue_target_and_the_longest_line_decides():
    assert CS.delivery_offset([{"line": "Get down now", "delivery": "shouted over the siren"}]) == 2.0
    assert CS.delivery_offset([{"line": "a b", "delivery": "whispered"},
                               {"line": "a much longer line here", "delivery": "flat"}]) == 0.0
    assert CS.delivery_offset([{"line": "Stay with me", "delivery": "barely a whisper"}]) == -4.0
    assert CS.delivery_offset([{"line": "It's fine", "delivery": "softly"}]) == -2.0
    assert CS.delivery_offset([]) == 0.0
    # the offset moves the target, not the bounds
    assert CS.dialogue_gain_db({"speech_lufs": -23.0}, -4.0) == -4.0
    assert CS.dialogue_gain_db({"speech_lufs": -23.0}, 2.0) == 2.0


def test_a_silent_block_is_levelled_as_a_bed():
    assert CS.bed_gain_db({"integrated_lufs": -13.9}) == -9.0      # b113: 9 LU over speech
    assert CS.bed_gain_db({"integrated_lufs": -30.0}) == 0.0
    assert CS.bed_gain_db({"integrated_lufs": -41.0}) == 6.0       # lifted, capped
    assert CS.bed_gain_db({"integrated_lufs": -36.0}) == 0.0
    assert CS.bed_gain_db({"speech_lufs": -20.0}) is None
    assert CS.bed_gain_db(None) is None


def test_placement_levels_silent_blocks_as_beds_and_speech_by_delivery():
    tracks = [{"id": "v1", "kind": "video", "idx": 0, "name": "V1"}]
    clips = [{"id": f"c{i}", "track_id": "v1", "block_id": f"b{i}", "asset_id": f"a{i}",
              "t_start_ms": 5000 * i, "duration_ms": 5000} for i in (1, 2, 3)]
    cut = {"tracks": tracks, "clips": clips, "assets": {}, "blocks": [],
           "levels": {"a1": {"speech_lufs": -23.0, "integrated_lufs": -20.0},
                      "a2": {"integrated_lufs": -15.0},
                      "a3": {"integrated_lufs": -15.0}},
           "voice": {"b1": {"speaks": True, "offset": -4.0},
                     "b2": {"speaks": False, "offset": 0.0}}}
    plan = CS.placement_plan({"cues": []}, cut, {"duck": False})
    # b1 whispers (-4 LU), b2 is a hot bed pulled to the reference, b3 is unknown:
    # it keeps the old dialogue rule and, having no speech reading, its level
    assert plan["detach_gain"] == {"c1": -4.0, "c2": -8.0}
