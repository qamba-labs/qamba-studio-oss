"""The animatic, rendered end to end through the REAL ffmpeg.

`test_animatic.py` pins the plan and the argument lists; this is what only the
binary can answer: that the segments concat with `-c copy`, that the file is
as long as the storyboard to within a frame, that it carries an audio stream,
and that the captions it registers parse. The database, the bucket and the
dialogue spine are stubbed — the handler's I/O is what is under test, not the
TTS engine.

Skipped when ffmpeg is absent, so a laptop without it still runs the suite.
"""
import json
import os
import shutil
import subprocess

import pytest

pytestmark = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg not installed")

BEATS_MS = [1100, 1350, 1250]          # 3.7s — deliberately not whole frames
LINES = [
    {"speaker": "Priya", "line": "Is that a bell?", "beat_id": "b0",
     "t0_ms": 180, "t1_ms": 980},
    {"speaker": "Dennis", "line": "Operationally, yes.", "beat_id": "b1",
     "t0_ms": 1320, "t1_ms": 2310},
]


def _mk(path, *args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args, str(path)], check=True)


def _probe(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json",
                        "-show_format", "-show_streams", str(path)],
                       capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


@pytest.fixture
def studio(tmp_path, monkeypatch):
    """A three-beat storyboard, a fake bucket, a fake database."""
    import sb
    import media
    import dialogue_spine
    src, out = tmp_path / "bucket", tmp_path / "published"
    src.mkdir()
    out.mkdir()
    _mk(src / "p1.png", "-f", "lavfi", "-i", "testsrc=size=1280x704", "-frames:v", "1")
    _mk(src / "p2.png", "-f", "lavfi", "-i", "smptebars=size=1024x1024", "-frames:v", "1")
    _mk(src / "spine.wav", "-f", "lavfi", "-i", "sine=frequency=330:duration=3.7",
        "-ac", "2", "-ar", "44100")

    scenes = [{"id": "S1", "idx": 1, "slug": "THE_BELL", "environment_id": None},
              {"id": "S0", "idx": 0, "slug": "COLD_OPEN", "environment_id": None}]
    beats = {
        "S0": [{"id": "b1", "scene_id": "S0", "idx": 1, "duration_ms": BEATS_MS[1],
                "meta": {"panel_asset_id": "p2"},
                "dialogue": [{"speaker": "Dennis", "line": "Operationally, yes."}],
                "action": "Dennis rings it."},
               {"id": "b0", "scene_id": "S0", "idx": 0, "duration_ms": BEATS_MS[0],
                "meta": {"panel_asset_id": "p1"},
                "dialogue": [{"speaker": "Priya", "line": "Is that a bell?"}],
                "action": "Priya points."}],
        "S1": [{"id": "b2", "scene_id": "S1", "idx": 0, "duration_ms": BEATS_MS[2],
                "meta": {}, "dialogue": [], "action": "The bell, alone on the counter."}],
    }
    keys = {"p1": "stills/p1.png", "p2": "stills/p2.png", "spine1": "blocks/E01/spine.wav"}
    registered, done = [], {}

    def get(path):
        if path.startswith("storyboards?"):
            return [{"id": "SB", "episode_id": "EP", "audio_asset_id": None, "audio_meta": {}}]
        if path.startswith("episodes?"):
            return [{"id": "EP", "code": "E01", "project_id": "PR"}]
        if path.startswith("projects?"):
            return [{"id": "PR", "medium": "film"}]
        if path.startswith("scenes?"):
            return scenes
        if path.startswith("beats?scene_id=eq."):
            return beats[path.split("eq.")[1].split("&")[0]]
        if path.startswith("assets?id=in."):
            ids = path.split("in.(")[1].split(")")[0].split(",")
            return [{"id": i, "kind": "image", "b2_key": keys[i]} for i in ids if i in keys]
        return []

    def b2_get(key, dest, **_kw):
        shutil.copy(src / os.path.basename(key), dest)
        return dest

    def b2_put(local, key, content_type="video/mp4", ai=None):
        shutil.copy(local, out / os.path.basename(key))

    def register_asset(key, kind, **kw):
        registered.append({"b2_key": key, "kind": kind, **kw})
        return {"id": f"asset{len(registered)}"}

    monkeypatch.setattr(sb, "get", get)
    monkeypatch.setattr(sb, "asset_by_id", lambda aid: {"id": aid, "b2_key": keys[aid]})
    monkeypatch.setattr(sb, "job_progress", lambda *a, **k: None)
    monkeypatch.setattr(sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(sb, "patch", lambda *a, **k: None)
    monkeypatch.setattr(sb, "register_asset", register_asset)
    monkeypatch.setattr(sb, "job_done", lambda jid, **f: done.update(f))
    monkeypatch.setattr(media, "b2_get", b2_get)
    monkeypatch.setattr(media, "b2_put", b2_put)
    monkeypatch.setattr(dialogue_spine, "build_for_storyboard",
                        lambda *a, **k: {"asset_id": "spine1", "lines": LINES, "spans": []})
    return {"out": out, "registered": registered, "done": done}


def _run():
    from handlers import animatic
    animatic.handle_animatic_render({"id": "job12345", "kind": "animatic_render",
                                     "payload": {"storyboard_id": "SB", "refit": False,
                                                 "captions": "sidecar"}})


def test_three_beats_render_voiced_and_captioned_within_a_frame(studio):
    _run()
    mp4 = studio["out"] / "animatic_job12345.mp4"
    info = _probe(mp4)
    plan_ms = sum(BEATS_MS)
    got_ms = float(info["format"]["duration"]) * 1000
    assert abs(got_ms - plan_ms) <= 1000 / 24 + 1, (got_ms, plan_ms)
    kinds = [s["codec_type"] for s in info["streams"]]
    assert "video" in kinds and "audio" in kinds
    v = [s for s in info["streams"] if s["codec_type"] == "video"][0]
    assert (v["width"], v["height"]) == (1280, 720)

    srt = (studio["out"] / "animatic_job12345.srt").read_text(encoding="utf-8")
    assert "00:00:00,180 --> 00:00:00,980\nPriya: Is that a bell?" in srt
    assert "00:00:01,320 --> 00:00:02,310\nDennis: Operationally, yes." in srt
    assert (studio["out"] / "animatic_job12345.vtt").read_text().startswith("WEBVTT")

    mp4_row = studio["registered"][0]
    assert mp4_row["kind"] == "render" and "animatic" in mp4_row["tags"]
    meta = mp4_row["meta"]
    assert meta["audio"] == "spine" and meta["storyboard_id"] == "SB"
    assert meta["total_ms"] == plan_ms
    assert [m["ref"] for m in meta["missing_visuals"]] == ["S2 b1"]
    assert [s["visual"] for s in meta["segments"]] == ["panel", "panel", "card"]
    caps = [r for r in studio["registered"] if r["kind"] == "file"]
    assert sorted(r["content_type"] for r in caps) == ["application/x-subrip", "text/vtt"]
    assert "voiced" in studio["done"]["progress_note"]


def test_the_timing_preview_is_the_launch_refit_and_never_writes_the_plan(studio, monkeypatch):
    # The render grows dialogue shots to their MEASURED lines before it packs
    # blocks; the animatic previews exactly that timing — in memory — so the
    # spine it records is the one the launch will find by content hash.
    from handlers import animatic, blocks
    seen = {}

    def refit(scenes, scene_beats, project_id, jid=None, persist=True):
        seen["persist"] = persist
        scene_beats["S0"][0]["duration_ms"] += 400      # grow one shot
        return 400, 1, []

    monkeypatch.setattr(blocks, "_refit_measured_beats", refit)
    animatic.handle_animatic_render({"id": "job12345", "kind": "animatic_render",
                                     "payload": {"storyboard_id": "SB"}})
    assert seen == {"persist": False}
    meta = studio["registered"][0]["meta"]
    assert meta["total_ms"] == sum(BEATS_MS) + 400
    assert meta["refit"] == {"grown_ms": 400, "shots": 1, "unmeasured": 0}


def test_burn_in_is_asked_of_this_ffmpeg_and_the_answer_is_recorded(studio):
    # Homebrew's ffmpeg has no `subtitles` filter (no libass); the pod's
    # usually does. Either way the sidecars are written and the asset says
    # which happened — a caption that silently failed to burn looks like one
    # that was never asked for.
    from handlers import animatic
    animatic.handle_animatic_render({"id": "job12345", "kind": "animatic_render",
                                     "payload": {"storyboard_id": "SB", "refit": False,
                                                 "captions": "burn"}})
    caps = studio["registered"][0]["meta"]["captions"]
    assert (studio["out"] / "animatic_job12345.srt").exists()
    if animatic.ffmpeg_has_filter("subtitles"):
        assert caps["burned"] is True
    else:
        assert caps["burned"] is False and "libass" in caps["burn_unavailable"]


def test_no_speech_engine_renders_silent_and_says_so(studio, monkeypatch):
    import dialogue_spine

    def boom(*a, **k):
        raise RuntimeError("run at 0ms has an uncast speaker")

    monkeypatch.setattr(dialogue_spine, "build_for_storyboard", boom)
    _run()
    info = _probe(studio["out"] / "animatic_job12345.mp4")
    assert "audio" in [s["codec_type"] for s in info["streams"]], \
        "a silent animatic still carries a track, so every player treats it alike"
    meta = studio["registered"][0]["meta"]
    assert meta["audio"] == "silent"
    assert "uncast speaker" in meta["audio_note"]
    # With no recording the captions come from the PLAN, and say so.
    assert meta["captions"]["source"] == "plan"
    assert "SILENT" in studio["done"]["progress_note"]
