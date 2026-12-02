"""The studio twin's cue sheet tools (COSTU-59): cue_sheet, edit_cue, run_cue_sheet.

The hosted twin's are covered through the MCP (mcp/test/cue.test.mjs); these run
the Python ones against a fake database, through worker/cue_sheet.py itself —
the same edit rules, and the real render_plan for the dry run.
"""
import copy

import pytest

import director_tools as D

SB = "sb-1"
SHEET = {
    "themes": [{"id": "main", "name": "Main", "key": "D minor", "bpm": 72, "motif_abc": None}],
    "cues": [
        {"id": "mu-open", "kind": "music", "status": "planned", "backend": "ace-step",
         "theme_id": "main", "intensity": 2, "start_ms": 0, "end_ms": 40000,
         "source": "derived", "attempts": 0, "history": []},
        {"id": "mu-yue2", "kind": "music", "status": "rendered", "backend": "yue2",
         "theme_id": "main", "intensity": 3, "start_ms": 40000, "end_ms": 90000,
         "source": "user", "attempts": 1, "history": [], "asset_id": "a-yue2", "job_id": "j9"},
        {"id": "fx-door", "kind": "sfx", "status": "planned", "backend": "stable-audio",
         "start_ms": 1000, "end_ms": 3000, "source": "derived", "attempts": 0, "history": []},
        {"id": "am-rain", "kind": "ambience", "status": "native", "backend": "stable-audio",
         "native_audio_policy": "keep", "start_ms": 0, "end_ms": 90000, "source": "derived",
         "history": []},
    ],
}
SCORE = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=72\nK:Dm\n"


@pytest.fixture
def db(monkeypatch):
    state = {"meta": {"cue_sheet": copy.deepcopy(SHEET), "bpm": 72},
             "patches": [], "jobs": []}

    def get(path):
        if path.startswith("storyboards?"):
            return [{"id": SB, "episode_id": "ep-1", "audio_meta": copy.deepcopy(state["meta"])}]
        if path.startswith("assets?"):
            return [{"id": "a-yue2", "meta": {"abc": SCORE, "family": "yue2"}}]
        if path.startswith("jobs?"):
            return [{"id": "j9", "status": "done", "error_msg": None, "progress": 1}]
        return []

    def patch(path, body):
        state["patches"].append((path, body))
        if path.startswith("storyboards?") and "audio_meta" in body:
            state["meta"] = copy.deepcopy(body["audio_meta"])

    monkeypatch.setattr(D.sb, "get", get)
    monkeypatch.setattr(D.sb, "patch", patch)
    monkeypatch.setattr(D.sb, "insert", lambda t, r: state["jobs"].append((t, r)) or {"id": "job-new", **r})
    monkeypatch.setattr(D, "_list_cuts", lambda client, pid, ep: [{"id": "tl-1", "name": "Main"}])
    monkeypatch.setenv("MODEL_TIER", "aws")
    return state


CTX = {"project_id": "p", "episode_id": "ep-1"}


def run(name, args):
    return D.execute(name, {"storyboard_id": SB, **args}, CTX)


def test_the_sheet_lists_music_counts_the_rest_and_hands_back_the_rendered_score(db):
    out = run("cue_sheet", {})
    assert [c["id"] for c in out["cues"]] == ["mu-open", "mu-yue2"]
    assert out["counts"]["ambience"] == {"native": 1}
    one = run("cue_sheet", {"cue_id": "mu-yue2"})
    assert one["score"] == SCORE and "a-yue2" in one["score_from"]
    assert one["job"]["status"] == "done"
    assert "mu-open" in run("cue_sheet", {"cue_id": "nope"})["music_cues"]


def test_an_edit_is_the_directors_and_leaves_the_rest_of_audio_meta_alone(db):
    out = run("edit_cue", {"cue_id": "mu-open", "patch": {"intensity": 4}})
    assert out["changed"] == ["intensity"]
    cue = next(c for c in db["meta"]["cue_sheet"]["cues"] if c["id"] == "mu-open")
    assert cue["intensity"] == 4 and cue["source"] == "director"
    assert db["meta"]["bpm"] == 72
    assert "error" in run("edit_cue", {"cue_id": "mu-open", "patch": {"kind": "karaoke"}})
    assert run("edit_cue", {"cue_id": "mu-open", "patch": {"intensity": 4}})["changed"] == []


def test_a_theme_edit_says_which_cues_follow_it(db):
    out = run("edit_cue", {"theme": {"id": "main", "motif_abc": "A8B8z16|D8F8z16|",
                                     "motif_chords": "Gm|Bb", "bpm": None}})
    assert out["theme"]["motif_chords"] == ["Gm", "Bb"]
    assert out["theme"]["bpm"] is None                      # cleared, not the 30 BPM floor
    assert out["follows"] == ["mu-open", "mu-yue2"]


def test_a_render_is_a_dry_run_until_confirmed_and_yue2_renders_on_the_cloud(db):
    dry = run("run_cue_sheet", {"op": "render"})
    assert dry["confirm_required"] and dry["would_render"] == ["mu-open", "fx-door"]
    assert dry["local_only_skipped"] == []
    assert db["jobs"] == []
    named = run("run_cue_sheet", {"op": "render", "cue_ids": ["mu-yue2"]})
    assert named["would_render"] == ["mu-yue2"] and named["local_only_skipped"] == []
    ok = run("run_cue_sheet", {"op": "render", "confirm": True})
    table, row = db["jobs"][0]
    assert table == "jobs" and row["kind"] == "cue_sheet" and row["lane"] == "cpu"
    # _insert_job names the job up front and the database keeps that id.
    assert row["payload"]["op"] == "render" and ok["job_id"] == row["id"]
    assert "local_only_override" not in row["payload"]      # a chat never grants it


def test_place_and_check_need_the_episodes_own_cut(db):
    assert "needs the cut" in run("run_cue_sheet", {"op": "place"})["error"]
    assert "no cut" in run("run_cue_sheet", {"op": "check", "timeline_id": "tl-x"})["error"]
    out = run("run_cue_sheet", {"op": "place", "timeline_id": "tl-1", "duck": True})
    row = db["jobs"][0][1]
    assert row["payload"] == {"op": "place", "storyboard_id": SB, "timeline_id": "tl-1",
                              "duck": True, "label": "cue sheet · place"}
    assert out["op"] == "place"
