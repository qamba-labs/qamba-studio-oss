"""The cue sheet's I/O shell (COSTU-59): a render lands on its CUE and never
becomes the master track; a failed render says so; a render pass queues one
job per cue and marks it; placement creates lanes before clips and records the
geometry it placed at. A fake PostgREST stands in for Supabase."""
import re

import pytest

import cue_sheet as CS
from handlers import cues


class FakeSB:
    def __init__(self, tables):
        self.t = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.inserts, self.patches, self.n = [], [], 0

    def _match(self, table, path):
        rows = self.t.get(table, [])
        for m in re.finditer(r"([a-z_]+)=(eq|in)\.\(?([^&)]*)\)?", path):
            col, op, val = m.groups()
            if col in ("select", "order", "limit"):
                continue
            vals = val.split(",") if op == "in" else [val]
            rows = [r for r in rows if str(r.get(col)) in vals]
        return rows

    def get(self, path):
        table = path.split("?")[0]
        if table == "assets" and "meta->>kind" in path:
            return [a for a in self.t.get("assets", [])
                    if (a.get("meta") or {}).get("kind") == "dialogue_spine"]
        return [dict(r) for r in self._match(table, path)]

    def insert(self, table, body):
        self.n += 1
        row = {"id": f"{table[:3]}{self.n}", **body}
        self.t.setdefault(table, []).append(row)
        self.inserts.append((table, row))
        return row

    def patch(self, path, body, want_rows=False):
        table = path.split("?")[0]
        for r in self._match(table, path):
            r.update(body)
        self.patches.append((path, body))

    def job_patch(self, jid, body):
        self.patches.append((f"jobs?id=eq.{jid}", body))


def _world():
    scenes = [{"id": "s1", "storyboard_id": "sb1", "idx": 0, "slug": "FLOOD", "duration_ms": 8000,
               "meta": {"purpose": "the barrier fails"}},
              {"id": "s2", "storyboard_id": "sb1", "idx": 1, "slug": "ROOF",
               "duration_ms": 6000, "meta": {}}]
    beats = [{"id": "b1", "scene_id": "s1", "idx": 0, "duration_ms": 8000,
              "dialogue": [{"speaker": "Mira", "line": "Go now, the water is rising."}]},
             {"id": "b2", "scene_id": "s2", "idx": 0, "duration_ms": 6000, "dialogue": []}]
    score = {"cues": [{"scene": "FLOOD", "intensity": 4, "purpose": "pulse"},
                      {"scene": "ROOF", "intensity": 2}]}
    return {
        "storyboards": [{"id": "sb1", "episode_id": "ep1", "audio_asset_id": None,
                         "audio_meta": {"score": score}, "brief": {}}],
        "episodes": [{"id": "ep1", "project_id": "p1"}],
        "scenes": scenes, "beats": beats,
        "generation_blocks": [{"id": "g1", "storyboard_id": "sb1", "idx": 0,
                               "scene_ids": ["s1", "s2"],
                               "beat_ids": ["b1", "b2"], "t_start_ms": 0,
                               "t_end_ms": 14000, "params": {}, "audio_mode": "native",
                               "audio_refs": [], "active_take_id": None}],
        "bible_entries": [], "assets": [], "take_reviews": [],
    }


@pytest.fixture
def fake(monkeypatch):
    f = FakeSB(_world())
    monkeypatch.setattr(cues, "sb", f)
    return f


def _sheet(fake):
    return fake.t["storyboards"][0]["audio_meta"].get("cue_sheet") or {}


def test_derive_writes_a_sheet_and_keeps_the_score(fake):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    meta = fake.t["storyboards"][0]["audio_meta"]
    assert meta["score"]["cues"] and meta["cue_sheet"]["cues"]


def test_render_queues_one_job_per_cue_and_marks_it(fake):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    cues.handle_cue_sheet({"id": "j2", "payload": {"storyboard_id": "sb1", "op": "render"}})
    jobs = [r for t, r in fake.inserts if t == "jobs"]
    assert jobs, "nothing queued"
    for j in jobs:
        assert j["payload"]["target"]["storyboard_id"] == "sb1"
        assert j["payload"]["target"]["cue_id"]
        assert j["kind"] in ("music_gen", "sfx_gen")
    queued = [c for c in _sheet(fake)["cues"] if c.get("status") == "queued"]
    assert len(queued) == len(jobs)
    # a second pass does not queue them again
    n = len(jobs)
    cues.handle_cue_sheet({"id": "j3", "payload": {"storyboard_id": "sb1", "op": "render"}})
    assert len([r for t, r in fake.inserts if t == "jobs"]) == n


def test_a_cue_render_lands_on_its_cue_not_the_master(fake):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    cid = _sheet(fake)["cues"][0]["id"]
    assert cues.land({"storyboard_id": "sb1", "cue_id": cid}, {"id": "a9"},
                     {"duration_ms": 9100}, job_id="jx") is True
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert (cue["asset_id"], cue["asset_ms"], cue["status"]) == ("a9", 9100, "rendered")
    assert fake.t["storyboards"][0]["audio_asset_id"] is None
    # a re-render keeps the previous take in history
    cues.land({"storyboard_id": "sb1", "cue_id": cid}, {"id": "a10"}, {"duration_ms": 9000})
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert cue["asset_id"] == "a10" and cue["history"][-1]["asset_id"] == "a9"
    assert cues.land({"storyboard_id": "sb1"}, {"id": "a11"}, {}) is False


def test_a_failed_render_marks_its_cue(fake):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    cid = _sheet(fake)["cues"][0]["id"]
    cues.fail({"storyboard_id": "sb1", "cue_id": cid}, "OOM", job_id="jz")
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert cue["status"] == "failed" and cue["error"] == "OOM"


def test_apply_placement_makes_lanes_before_clips_and_records_geometry(fake):
    story = fake.t["storyboards"][0]
    sheet = {"cues": [{"id": "c1", "kind": "music", "status": "rendered"}], "mix": {}}
    story["audio_meta"]["cue_sheet"] = sheet
    cut = {"tracks": [{"id": "v1", "kind": "video", "idx": 0, "name": "V1"}],
           "clips": [{"id": "p1", "track_id": "v1", "asset_id": "tk", "t_start_ms": 0,
                      "duration_ms": 14000, "in_ms": 0, "block_id": "g1"}],
           "assets": {}}
    plan = {"lanes": [{"role": "dialogue", "slot": 0, "name": "Dialogue", "create": True},
                      {"role": "music", "slot": 0, "name": "Music", "create": True}],
            "detach": ["p1"],
            "insert": [{"id": "c1", "role": "music", "slot": 0,
                        "clip": {"asset_id": "m1", "t_start_ms": 0, "duration_ms": 8000,
                                 "in_ms": 0, "out_ms": 8000, "gain_db": -9.0,
                                 "ops": [{"op": "fade", "in_ms": 1500, "out_ms": 2500}],
                                 "label": "cue c1"}}],
            "update": [], "keep": [], "skipped": [], "notes": [],
            "automation": [{"role": "music", "slot": 0, "track_id": None,
                            "duck_under": "dialogue", "points": [{"t_ms": 0, "gain_db": 0}]}]}
    out = cues.apply_placement(story, "tl1", cut, sheet, plan)
    order = [t for t, _ in fake.inserts]
    assert order.index("tracks") < order.index("clips")
    music_lane = [r for t, r in fake.inserts if t == "tracks" and r["name"] == "Music"][0]
    dia_lane = [r for t, r in fake.inserts if t == "tracks" and r["name"] == "Dialogue"][0]
    clip = [r for t, r in fake.inserts if t == "clips" and r.get("label") == "cue c1"][0]
    assert clip["track_id"] == music_lane["id"]
    placed = sheet["cues"][0]["placement"]
    assert placed["clip_id"] == clip["id"] and placed["geom"]["fade_in_ms"] == 1500
    assert sheet["cues"][0]["status"] == "placed"
    ducks = [b for p, b in fake.patches if p == f"tracks?id=eq.{music_lane['id']}"]
    assert ducks and ducks[0]["duck_under_track_id"] == dia_lane["id"]
    assert ("timelines?id=eq.tl1", {"render_stale": True}) in fake.patches
    assert out["inserted"] == 1 and out["detached"] == 1


def test_unknown_op_is_refused(fake):
    with pytest.raises(RuntimeError):
        cues.handle_cue_sheet({"id": "j", "payload": {"storyboard_id": "sb1", "op": "mix"}})


def test_a_landing_render_records_its_quiet_stretches_keyed_to_itself(fake, monkeypatch):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    cid = _sheet(fake)["cues"][0]["id"]
    seen = []
    monkeypatch.setattr(cues, "measure_quiet",
                        lambda path, ms=None: seen.append((path, ms)) or [[0, 2500]])
    cues.land({"storyboard_id": "sb1", "cue_id": cid}, {"id": "a9"},
              {"duration_ms": 9100}, path="/tmp/x.mp3")
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert seen == [("/tmp/x.mp3", 9100)]
    assert cue["quiet"] == {"asset_id": "a9", "spans": [[0, 2500]]}


def test_a_failed_measurement_still_lands_the_render(fake, monkeypatch):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    cid = _sheet(fake)["cues"][0]["id"]

    def boom(path, ms=None):
        raise RuntimeError("no ffmpeg")
    monkeypatch.setattr(cues, "measure_quiet", boom)
    assert cues.land({"storyboard_id": "sb1", "cue_id": cid}, {"id": "a9"},
                     {"duration_ms": 9100}, path="/tmp/x.mp3") is True
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert cue["status"] == "rendered" and "quiet" not in cue


def test_backfill_measures_only_music_whose_current_render_is_unmeasured(fake, monkeypatch):
    fake.t["assets"] = [{"id": "m1", "b2_key": "library/music/m1.mp3", "duration_ms": 60000},
                        {"id": "m2", "b2_key": "library/music/m2.mp3", "duration_ms": 50000},
                        {"id": "m3", "b2_key": "library/music/m3.mp3", "duration_ms": 40000},
                        {"id": "s1", "b2_key": "library/sfx/s1.mp3", "duration_ms": 4000}]
    sheet = {"cues": [
        {"id": "a", "kind": "music", "asset_id": "m1"},                     # never measured
        {"id": "b", "kind": "music", "asset_id": "m2",                      # re-rendered
         "quiet": {"asset_id": "m-old", "spans": [[0, 9000]]}},
        {"id": "c", "kind": "music", "asset_id": "m3",                      # current
         "quiet": {"asset_id": "m3", "spans": []},
         "provenance": {"lufs": -18.0, "asset_id": "m3"}},
        {"id": "d", "kind": "sfx", "asset_id": "s1"},                       # not music
        {"id": "e", "kind": "music"}]}                                      # not rendered
    got = []
    monkeypatch.setattr(cues.media, "b2_get", lambda key, dest: got.append(key))
    monkeypatch.setattr(cues, "measure_quiet", lambda path, ms=None: [[0, ms // 20]])
    monkeypatch.setattr(cues.media, "loudness", lambda path: (-19.4, -3.2))
    assert cues.backfill_quiet(sheet) == 2
    assert sorted(got) == ["library/music/m1.mp3", "library/music/m2.mp3"]
    by = {c["id"]: c for c in sheet["cues"]}
    assert by["a"]["quiet"] == {"asset_id": "m1", "spans": [[0, 3000]]}
    assert by["b"]["quiet"] == {"asset_id": "m2", "spans": [[0, 2500]]}
    assert by["c"]["quiet"]["spans"] == []


def test_backfill_measures_the_loudness_a_cue_is_placed_by(fake, monkeypatch):
    # quiet is current but nothing ever measured how loud the render is — the
    # placement then assumed -13 LUFS for every cue (audio-voice.md §4.2)
    fake.t["assets"] = [{"id": "m3", "b2_key": "library/music/m3.mp3", "duration_ms": 40000}]
    sheet = {"cues": [{"id": "c", "kind": "music", "asset_id": "m3",
                       "quiet": {"asset_id": "m3", "spans": []},
                       "provenance": {"lufs": -12.0, "asset_id": "m-old", "model": "x"}}]}
    got = []
    monkeypatch.setattr(cues.media, "b2_get", lambda key, dest: got.append(key))
    monkeypatch.setattr(cues, "measure_quiet", lambda *a, **k: 1 / 0)   # must not re-run
    monkeypatch.setattr(cues.media, "loudness", lambda path: (-19.44, -3.21))
    assert cues.backfill_quiet(sheet) == 1 and got == ["library/music/m3.mp3"]
    prov = sheet["cues"][0]["provenance"]
    assert prov == {"lufs": -19.4, "tp": -3.2, "asset_id": "m3", "model": "x"}
    assert cues.CS.cue_lufs(sheet["cues"][0]) == -19.4


def test_a_landing_render_records_its_loudness(fake, monkeypatch):
    cues.handle_cue_sheet({"id": "j1", "payload": {"storyboard_id": "sb1", "op": "derive"}})
    cid = _sheet(fake)["cues"][0]["id"]
    monkeypatch.setattr(cues, "measure_quiet", lambda path, ms=None: [])
    monkeypatch.setattr(cues.media, "loudness", lambda path: (-17.96, -1.04))
    cues.land({"storyboard_id": "sb1", "cue_id": cid}, {"id": "a9"},
              {"duration_ms": 9100}, path="/tmp/x.mp3")
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert cue["provenance"]["lufs"] == -18.0 and cue["provenance"]["asset_id"] == "a9"
    # silence is not a loudness
    monkeypatch.setattr(cues.media, "loudness", lambda path: (-70.0, None))
    cues.land({"storyboard_id": "sb1", "cue_id": cid}, {"id": "a10"},
              {"duration_ms": 9100}, path="/tmp/y.mp3")
    cue = [c for c in _sheet(fake)["cues"] if c["id"] == cid][0]
    assert cues.CS.cue_lufs(cue) is None
