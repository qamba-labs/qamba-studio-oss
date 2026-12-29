"""A video model per scene: what each block is planned to, and how takes from
different models are joined."""
import shutil

import pytest

import media
import planner
import scene_models as SM

LIMITS = {"minimax-h3": 14292, "long-model": 40000}


@pytest.fixture(autouse=True)
def limits(monkeypatch):
    monkeypatch.setattr(SM, "model_key_of", lambda m: m)
    monkeypatch.setattr(SM, "limits_for", lambda k, extended=False: (
        {"block_max_ms": LIMITS[k]} if k in LIMITS else None))


def _scene(sid, secs, model=None, env="e1"):
    return {"id": sid, "slug": sid, "environment_id": env, "meta": {"video_model": model} if model else {},
            "beats": [{"id": f"{sid}-{i}", "duration_ms": 5000, "dialogue": []} for i in range(secs // 5)]}


def _plan(scenes, **k):
    plan = SM.plan_for(scenes, "minimax-h3", **k)
    return planner.plan_blocks(
        [{"id": s["id"], "environment_id": s["environment_id"], "beats": s["beats"],
          "limits": SM.planner_limits(plan[s["id"]])} for s in scenes], medium="film")


def _ms(b):
    return b["t_end_ms"] - b["t_start_ms"]


def test_a_scene_packs_to_its_own_models_ceiling():
    assert [_ms(b) for b in _plan([_scene("a", 40, "long-model")])] == [40000]
    assert max(_ms(b) for b in _plan([_scene("a", 40)])) <= 14292


def test_a_block_never_spans_two_models_even_in_one_place():
    blocks = _plan([_scene("a", 10), _scene("b", 10, "long-model"), _scene("c", 10)])
    assert [b["scene_ids"] for b in blocks] == [["a"], ["b"], ["c"]]
    assert sum(_ms(b) for b in blocks) == 30000


def test_this_machines_own_ceiling_still_applies():
    blocks = _plan([_scene("a", 40, "long-model")], cap=lambda ms: min(ms, 10000))
    assert max(_ms(b) for b in blocks) <= 10000


def test_a_cloud_model_is_refused_by_name(monkeypatch):
    """A project planned in the hosted studio can carry one."""
    with pytest.raises(ValueError, match="atlas-happywan is a cloud model.*scene a"):
        SM.plan_for([_scene("a", 10, "atlas-happywan")], "minimax-h3")


def test_a_model_with_no_published_length_is_refused():
    with pytest.raises(ValueError, match="no length limits"):
        SM.plan_for([_scene("a", 10, "mystery")], "minimax-h3")


# ---- real ffmpeg -----------------------------------------------------------

ff = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="no ffmpeg")


def _clip(path, secs, size="320x180", rate=24, sound=True, sr=48000):
    media.run_ff(["-f", "lavfi", "-i", f"testsrc=s={size}:r={rate}:d={secs}"]
                 + (["-f", "lavfi", "-i", f"sine=f=440:r={sr}:d={secs}"] if sound else [])
                 + ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast"]
                 + (["-c:a", "aac", "-shortest"] if sound else []) + [str(path)], "fixture")
    return str(path)


@ff
def test_takes_of_one_format_are_joined_without_encoding(tmp_path):
    a, b = _clip(tmp_path / "a.mp4", 1), _clip(tmp_path / "b.mp4", 1)
    out = str(tmp_path / "o.mp4")
    assert media.join_videos([a, b], out) is None
    assert abs(media.probe(out)["duration_ms"] - 2000) <= 60
    assert sorted(p.name for p in tmp_path.iterdir()) == ["a.mp4", "b.mp4", "o.mp4"]


@ff
def test_takes_of_different_models_are_brought_to_one_format(tmp_path):
    """Frame, rate and sound all differ, and one take is silent."""
    a = _clip(tmp_path / "a.mp4", 1, "320x176", 24, sr=32000)
    b = _clip(tmp_path / "b.mp4", 3, "640x360", 30)
    c = _clip(tmp_path / "c.mp4", 1, "320x176", 24, sound=False)
    out = str(tmp_path / "o.mp4")
    assert media.join_videos([a, b, c], out) == {"width": 640, "height": 360, "rate": "30/1"}
    got = media.probe(out)
    assert (got["width"], got["height"], got["fps"], got["has_audio"]) == (640, 360, 30.0, True)
    assert abs(got["duration_ms"] - 5000) <= 120
    # every frame of the whole join decodes, which a stream copy would fail
    media.run_ff(["-xerror", "-i", out, "-f", "null", "-"], "decode")


def test_join_target_is_the_format_with_the_most_running_time():
    f = lambda w, h, r: {"picture": ("h264", w, h, "yuv420p", r), "sound": ("aac", "48000", 2)}  # noqa: E731
    assert media.join_target([f(2, 2, "24/1")] * 2, [1, 1]) is None
    assert media.join_target([f(1280, 704, "24/1"), f(1920, 1080, "24/1"), f(1280, 704, "24/1")],
                             [14000, 20000, 14000])["width"] == 1280
