"""A new sound for a dialogue-free take its review flagged (bed_replace.py, the
cue sheet's `rescore_beds` op; research/maestro2/audio-voice.md §5.3, item #3),
and the two things that make a new take reach the mix: placement's opt-in
`follow_takes` and the mix check's DIALOGUE_TAKE."""
import bed_replace as BR
import cue_sheet as CS
from handlers import cues

from test_cue_handlers import FakeSB


MUSIC = {"issues": [{"code": "UNREQUESTED_MUSIC", "severity": "medium"}]}
BABBLE = {"issues": [{"code": "UNSCRIPTED_SPEECH", "severity": "medium"}]}


def _blocks():
    return [{"id": "g1", "idx": 0, "audio_mode": "native", "active_take_id": "t1"},
            {"id": "g2", "idx": 1, "audio_mode": "native", "active_take_id": "t2"},
            {"id": "g3", "idx": 2, "audio_mode": "locked", "active_take_id": "t3"},
            {"id": "g4", "idx": 3, "audio_mode": "native", "active_take_id": "t4"},
            {"id": "g5", "idx": 4, "audio_mode": "native", "active_take_id": "t5"}]


TAKES = {"t1": {"asset_id": "a1", "kind": "master"}, "t2": {"asset_id": "a2", "kind": "master"},
         "t3": {"asset_id": "a3", "kind": "master"}, "t4": {"asset_id": "a4", "kind": "audio"},
         "t5": {"asset_id": "a5", "kind": "master"}}


def test_only_flagged_dialogue_free_takes_are_candidates_and_the_rest_say_why():
    speaks = {"g2": True}
    reviews = {"t1": MUSIC, "t2": MUSIC, "t3": MUSIC, "t4": MUSIC, "t5": BABBLE}
    todo, skipped = BR.candidates(_blocks(), speaks=speaks, takes=TAKES, reviews=reviews)
    assert [c["block"] for c in todo] == ["b1"] and todo[0]["reasons"] == ["music"]
    why = {s["block"]: s["why"] for s in skipped}
    assert "scripts a line" in why["b2"]                 # music under dialogue: re-render
    assert "locked" in why["b3"]
    assert "already a replacement" in why["b4"]
    assert "b5" not in why                                # babble is opt-in
    todo, _ = BR.candidates(_blocks(), speaks=speaks, takes=TAKES, reviews=reviews,
                            reasons=["music", "speech"])
    assert [c["block"] for c in todo] == ["b1", "b5"] and todo[1]["reasons"] == ["speech"]


def test_a_named_block_is_rescored_flagged_or_not_but_never_one_that_speaks():
    todo, skipped = BR.candidates(_blocks(), speaks={"g2": True}, takes=TAKES, reviews={},
                                  block_ids=["g4", "g2"])
    assert [c["block"] for c in todo] == ["b4"] and todo[0]["reasons"] == []
    assert skipped[0]["block"] == "b2"
    # the seed is the block's, so a second run renders the same thing
    again, _ = BR.candidates(_blocks(), speaks={}, takes=TAKES, reviews={}, block_ids=["g4"])
    assert again[0]["seed"] == todo[0]["seed"]


def test_the_job_is_the_notes_recipe_and_lands_pending_with_a_review():
    c = {"block_id": "g1", "block": "b1", "take_id": "t1", "asset_id": "a1",
         "reasons": ["music"], "seed": 42}
    row = BR.job_row(c, prompt="Rain on corrugated iron.", project_id="p1", episode_id="e1")
    p = row["payload"]
    assert row["kind"] == "v2a_gen" and row["lane"] == "gpu"
    assert (p["negative"], p["cfg"], p["steps"]) == ("music, speech, voices", 4.5, 25)
    assert p["activate"] == "review" and p["review"] is True and p["take_id"] == "t1"
    assert p["source_asset_id"] == "a1" and p["block_id"] == "g1" and p["seed"] == 42
    assert BR.job_row(c, prompt="", activate="replace")["payload"]["activate"] == "replace"
    assert BR.job_row(c, prompt="", activate="anything")["payload"]["activate"] == "review"
    # a plane with no reviewer (a local project) can ask for the take alone
    assert "review" not in BR.job_row(c, prompt="", review=False)["payload"]


def test_the_prompt_is_the_blocks_own_soundscape_clipped_at_a_sentence():
    long = "Rain drums on the tin roof. " * 12
    out = BR.prompt_of({"soundscape": long})
    assert len(out) <= BR.PROMPT_MAX and out.endswith(".")
    assert BR.prompt_of({"soundscape": "Wind."}) == "Wind."
    assert BR.prompt_of("not a dict") == "" and BR.prompt_of(None) == ""


def _world():
    return {
        "storyboards": [{"id": "sb1", "episode_id": "ep1", "audio_meta": {}, "brief": {}}],
        "episodes": [{"id": "ep1", "project_id": "p1"}],
        "scenes": [{"id": "s1", "storyboard_id": "sb1", "idx": 0, "slug": "DOCK"}],
        "beats": [{"id": "bt1", "scene_id": "s1", "idx": 0, "duration_ms": 6000, "dialogue": []},
                  {"id": "bt2", "scene_id": "s1", "idx": 1, "duration_ms": 6000,
                   "dialogue": [{"speaker": "Mira", "line": "Go."}]}],
        "generation_blocks": [
            {"id": "g1", "storyboard_id": "sb1", "idx": 0, "scene_ids": ["s1"], "beat_ids": ["bt1"],
             "audio_mode": "native", "params": {}, "active_take_id": "t1",
             "compiled_prompt": {"soundscape": "Rain on the dock boards.", "music": "N/A"}},
            {"id": "g2", "storyboard_id": "sb1", "idx": 1, "scene_ids": ["s1"], "beat_ids": ["bt2"],
             "audio_mode": "native", "params": {}, "active_take_id": "t2"}],
        "block_takes": [{"id": "t1", "asset_id": "a1", "kind": "master"},
                        {"id": "t2", "asset_id": "a2", "kind": "master"}],
        "take_reviews": [{"take_id": "t1", **MUSIC}, {"take_id": "t2", **MUSIC}],
        "assets": [],
    }


def test_the_op_is_a_dry_run_until_confirmed(monkeypatch):
    fake = FakeSB(_world())
    monkeypatch.setattr(cues, "sb", fake)
    story = fake.t["storyboards"][0]
    dry = cues._rescore_beds({"id": "j"}, story, {})
    assert dry["confirm_required"] and [c["block"] for c in dry["would_rescore"]] == ["b1"]
    assert dry["skipped"][0]["block"] == "b2" and not fake.inserts
    out = cues._rescore_beds({"id": "j"}, story, {"confirm": True})
    (table, row), = fake.inserts
    assert table == "jobs" and row["kind"] == "v2a_gen"
    assert row["payload"]["prompt"] == "Rain on the dock boards."
    assert row["project_id"] == "p1" and out["queued"][0]["block"] == "b1"
    assert row["payload"]["review"] is True
    fake.inserts.clear()
    cues._rescore_beds({"id": "j"}, story, {"confirm": True, "review": False})
    (_, row), = fake.inserts
    assert "review" not in row["payload"]


def _placed_cut(half_asset="a1", pic_asset="a9", level=None, gate=None):
    tracks = [{"id": "v1", "kind": "video", "idx": 0, "name": "V1"},
              {"id": "dl", "kind": "audio", "idx": 1, "name": "Dialogue"}]
    clips = [{"id": "p1", "track_id": "v1", "block_id": "g1", "asset_id": pic_asset,
              "t_start_ms": 5000, "duration_ms": 6000, "in_ms": 0, "out_ms": 6000,
              "audio_detached": True, "linked_clip_id": "h1"},
             {"id": "h1", "track_id": "dl", "block_id": "g1", "asset_id": half_asset,
              "t_start_ms": 5000, "duration_ms": 6000, "in_ms": 0, "out_ms": 6000,
              "gain_db": -9.0, "linked_clip_id": "p1"}]
    return {"tracks": tracks, "clips": clips, "assets": {}, "blocks": [], "speech": [],
            "timeline_id": "tl1", "levels": {pic_asset: level} if level else {},
            "voice": {"g1": {"speaks": False, "offset": 0.0}}}


def test_a_detached_half_follows_its_pictures_take_only_when_asked():
    cut = _placed_cut(level={"integrated_lufs": -33.0})
    plan = CS.placement_plan({"cues": []}, cut, {"duck": False})
    assert plan["repoint"] == []
    plan = CS.placement_plan({"cues": []}, cut, {"duck": False, "follow_takes": True})
    (r,) = plan["repoint"]
    assert r["clip_id"] == "h1" and r["patch"]["asset_id"] == "a9"
    assert (r["patch"]["t_start_ms"], r["patch"]["duration_ms"]) == (5000, 6000)
    assert r["patch"]["gain_db"] == 0.0              # a -33 LUFS bed: inside the band
    loud = CS.placement_plan({"cues": []}, _placed_cut(level={"integrated_lufs": -15.0}),
                             {"duck": False, "follow_takes": True})
    assert loud["repoint"][0]["patch"]["gain_db"] == -8.0     # the new take's own level
    # an unmeasured new take plays at 0 dB, and says so
    bare = CS.placement_plan({"cues": []}, _placed_cut(), {"duck": False, "follow_takes": True})
    assert bare["repoint"][0]["patch"]["gain_db"] == 0.0 and bare["notes"]
    # a half already on its picture's take is left alone
    same = CS.placement_plan({"cues": []}, _placed_cut(half_asset="a9"),
                             {"duck": False, "follow_takes": True})
    assert same["repoint"] == []


def test_a_gated_half_is_not_repointed_under_its_pieces():
    sheet = {"cues": [], "mix": {"gate": {"tl1": {"h1": {"asset_id": "a1",
                                                         "pieces": ["h1", "h2"]}}}}}
    plan = CS.placement_plan(sheet, _placed_cut(), {"duck": False, "follow_takes": True})
    assert plan["repoint"] == [] and "gated" in plan["skipped"][0]["why"]


def test_the_mix_check_names_a_dialogue_clip_on_another_take():
    issues = CS.check_mix({"cues": []}, _placed_cut())
    assert [i["code"] for i in issues] == ["DIALOGUE_TAKE"]
    assert not CS.check_mix({"cues": []}, _placed_cut(half_asset="a9"))


def test_placing_with_follow_takes_writes_the_repoint(monkeypatch):
    fake = FakeSB({"storyboards": [{"id": "sb1", "audio_meta": {}}], "timelines": [{"id": "tl1"}],
                   "clips": [{"id": "h1"}]})
    monkeypatch.setattr(cues, "sb", fake)
    plan = {"lanes": [], "detach": [], "insert": [], "update": [], "automation": [],
            "keep": [], "skipped": [], "notes": [], "detach_gain": {},
            "repoint": [{"clip_id": "h1", "patch": {"asset_id": "a9", "gain_db": -2.0}}]}
    out = cues.apply_placement({"id": "sb1"}, "tl1", {"tracks": [], "clips": [], "assets": {}},
                               {"cues": []}, plan)
    assert out["repointed"] == 1
    assert ("clips?id=eq.h1", {"asset_id": "a9", "gain_db": -2.0}) in fake.patches
    assert ("timelines?id=eq.tl1", {"render_stale": True}) in fake.patches


def test_a_rescored_take_asks_for_a_review_that_carries_its_pictures_judgement(monkeypatch):
    from handlers import blocks as HB
    from handlers import v2a
    inserted = []

    class SB:
        def get(self, path):
            if path.startswith("storyboards"):
                return [{"episode_id": "ep1"}]
            return [{"id": "ep1", "code": "EP01", "project_id": "p1"}]

        def insert(self, table, body):
            inserted.append((table, body))
            return {"id": "j1"}

        def patch(self, *a, **k):
            pass

        def job_done(self, *a, **k):
            pass

        def job_progress(self, *a, **k):
            pass

    monkeypatch.setattr(v2a, "sb", SB())
    monkeypatch.setattr(v2a.media, "b2_get", lambda *a, **k: None)
    monkeypatch.setattr(v2a.media, "replace_audio", lambda *a, **k: None)
    monkeypatch.setattr(HB, "_load_block", lambda bid: {"id": bid, "idx": 0,
                                                        "storyboard_id": "sb1"})
    monkeypatch.setattr(HB, "_publish_derived_take",
                        lambda *a, **k: ({"id": "asset9", "b2_key": "k"}, {"id": "take9"}))
    job = {"id": "jv"}
    payload = {"block_id": "g1", "take_id": "t1", "review": True, "activate": "review"}
    v2a._publish_take(job, payload, {"id": "a1", "b2_key": "x.mp4"}, {"id": "au"}, "/tmp/x.mp3", {})
    (table, row), = [(t, r) for t, r in inserted if r.get("kind") == "take_review"]
    assert row["payload"] == {"take_id": "take9", "block_id": "g1", "auto_retake": False,
                              "picture_from_take_id": "t1"}
    inserted.clear()
    v2a._publish_take(job, {"block_id": "g1"}, {"id": "a1", "b2_key": "x.mp4"}, {"id": "au"},
                      "/tmp/x.mp3", {})
    assert not inserted                                   # the studio's own v2a flows: unchanged
