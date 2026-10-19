"""A whole `tl_render`, through the real binary, over a fake database.

ED-1 stage B (research/maestro2/editor-llm-lora-perf.md): every video lane is
rendered at its timeline time, composited over the base lane the way the
preview stacks them. These drive `handle_tl_render` itself — the layout, the
per-clip intermediates, the assembly, the composite and the mix — with only the
database and the bucket faked, and then READ the delivered file: colours at
instants, a layer's bounding box, a click's onset, the duration. The sources
are solid colours so where things landed is a measurement, not an inference.
"""
import os
import shutil
import struct
import subprocess
import uuid

import pytest

import layer_geometry as LG

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")

W, H, FPS = 320, 180, 24


def _src(path, color, ms, tone=None):
    args = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
            "-i", f"color=c={color}:s={W}x{H}:r={FPS}:d={ms / 1000:.3f}"]
    if tone:
        args += ["-f", "lavfi", "-i", f"sine=f={tone}:sample_rate=48000:d={ms / 1000:.3f}"]
    args += ["-pix_fmt", "yuv420p"] + (["-c:a", "aac"] if tone else []) + [path]
    subprocess.run(args, check=True)


def _click(path, ms, at_ms):
    """Silence with one loud 20ms burst at `at_ms` — an audio lane's cue."""
    expr = f"if(between(t\\,{at_ms / 1000:.3f}\\,{(at_ms + 20) / 1000:.3f})\\,0.9*sin(2*PI*1000*t)\\,0)"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                    "-i", f"aevalsrc={expr}:s=48000:d={ms / 1000:.3f}", "-c:a", "aac", path],
                   check=True)


def _track(tid, kind, idx, **kw):
    return {"id": tid, "kind": kind, "idx": idx, "name": tid, "muted": False, "solo": False,
            "gain_db": 0, "automation": [], "audio_fx": [], **kw}


def _clip(cid, track, asset, t, dur, **kw):
    return {"id": cid, "track_id": track, "asset_id": asset, "t_start_ms": t,
            "duration_ms": dur, "in_ms": 0, "out_ms": None, "ops": [], "label": cid,
            "gain_db": 0, "audio_detached": False, "transition_in": None, "post": None, **kw}


def _render(tmp_path, monkeypatch, tracks, clips, assets, payload=None, everything=False):
    """Run handle_tl_render over rows; -> (the delivered file, the registered meta),
    or with `everything` every file put and every asset registered."""
    from handlers import render
    import media
    import sb

    files = {a["b2_key"]: a.pop("_file") for a in assets.values()}
    tl = {"id": "tl1", "episode_id": "ep1", "width": W, "height": H, "fps": FPS}
    ep = {"id": "ep1", "code": "E1", "project_id": "p1"}
    got = {}

    def get(path):
        if path.startswith("timelines?"):
            return [tl]
        if path.startswith("episodes?"):
            return [ep]
        if path.startswith("tracks?"):
            return sorted(tracks, key=lambda t: t["idx"])
        if path.startswith("clips?track_id=eq."):
            tid = path.split("eq.")[1].split("&")[0]
            return sorted([c for c in clips if c["track_id"] == tid],
                          key=lambda c: c["t_start_ms"])
        raise AssertionError(path)

    def put(local, key, content_type=None, ai=None):
        dst = str(tmp_path / os.path.basename(key))
        shutil.copyfile(local, dst)
        got.setdefault("files", {})[key] = dst

    def register(key, kind, **kw):
        got.setdefault("assets", []).append((key, kw.get("meta")))
        return {"id": f"asset-{len(got['assets'])}", "meta": kw.get("meta")}

    monkeypatch.setattr(render, "CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(render, "project_post_defaults", lambda pid: ({}, None, {}))
    monkeypatch.setattr(sb, "get", get)
    monkeypatch.setattr(sb, "asset_by_id", lambda aid: dict(assets[aid]))
    monkeypatch.setattr(sb, "job_progress", lambda *a, **k: None)
    monkeypatch.setattr(sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(sb, "job_done", lambda *a, **k: None)
    monkeypatch.setattr(sb, "patch", lambda *a, **k: None)
    monkeypatch.setattr(sb, "register_asset", register)
    monkeypatch.setattr(media, "b2_get", lambda key, dest, **k: shutil.copyfile(files[key], dest))
    monkeypatch.setattr(media, "b2_put", put)
    job = {"id": f"t{uuid.uuid4().hex[:10]}", "lane": "cpu",
           "payload": {"timeline_id": "tl1", **(payload or {})}}
    render.handle_tl_render(job)
    if everything:
        return got
    key, meta = got["assets"][0]
    return got["files"][key], meta


def _frame(path, t):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", path,
                          "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         check=True, capture_output=True).stdout
    assert len(raw) == W * H * 3
    return raw


def _px(raw, x, y):
    i = (y * W + x) * 3
    return raw[i], raw[i + 1], raw[i + 2]


def _is(rgb, name):
    r, g, b = rgb
    return {"red": r > 150 and g < 90 and b < 90,
            "green": g > 100 and r < 90 and b < 90,
            "blue": b > 150 and r < 90 and g < 90,
            "black": r < 40 and g < 40 and b < 40}[name]


def _box(raw, name):
    xs, ys = [], []
    for y in range(0, H):
        for x in range(0, W):
            if _is(_px(raw, x, y), name):
                xs.append(x)
                ys.append(y)
    return (min(xs), min(ys), max(xs) - min(xs) + 1, max(ys) - min(ys) + 1) if xs else None


def _duration_ms(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                          "-of", "csv=p=0", path], check=True, capture_output=True,
                         text=True).stdout
    return float(out) * 1000


def _pcm(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", "0:a", "-ac", "1",
                          "-ar", "48000", "-f", "s16le", "-"],
                         check=True, capture_output=True).stdout
    return struct.unpack(f"<{len(raw) // 2}h", raw)


def _onset_ms(samples, after_ms=0, thresh=6000):
    for i in range(int(after_ms * 48), len(samples)):
        if abs(samples[i]) > thresh:
            return i / 48.0
    return None


@pytest.fixture
def media_dir(tmp_path):
    d = tmp_path / "src"
    d.mkdir()
    return d


def _asset(aid, path, ms, **kw):
    return {"id": aid, "b2_key": f"k/{aid}.mp4", "width": W, "height": H,
            "duration_ms": ms, "fps": FPS, "_file": str(path), **kw}


def test_a_v1_gap_is_black_and_every_lane_keeps_its_timeline_time(tmp_path, monkeypatch, media_dir):
    """(a) the gap renders black and the next shot starts at its own t_start;
    (b) a half-scale V2 clip lands on the geometry twin's rect;
    (c) a click on A1 coincides with the picture change it was cut to;
    (d) the file is exactly as long as the timeline."""
    _src(media_dir / "red.mp4", "red", 1000)
    _src(media_dir / "green.mp4", "green", 1000)
    _src(media_dir / "blue.mp4", "blue", 1500)
    _click(str(media_dir / "click.m4a"), 3000, 2000)
    assets = {"red": _asset("red", media_dir / "red.mp4", 1000),
              "green": _asset("green", media_dir / "green.mp4", 1000),
              "blue": _asset("blue", media_dir / "blue.mp4", 1500),
              "click": {**_asset("click", media_dir / "click.m4a", 3000), "b2_key": "k/click.m4a"}}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1), _track("a1", "audio", 2)]
    clips = [_clip("A", "v1", "red", 0, 1000),
             _clip("B", "v1", "green", 2000, 1000),
             _clip("C", "v2", "blue", 250, 1500,
                   ops=[{"op": "transform", "scale": 0.5}]),
             _clip("K", "a1", "click", 0, 3000)]
    out, meta = _render(tmp_path, monkeypatch, tracks, clips, assets)

    # (d)
    assert abs(_duration_ms(out) - 3000) <= 60
    assert meta["render_recipe"] >= 3 and meta["layers"] == 1
    # (a) the base: red, then black through the gap, then green at 2.0s
    f = _frame(out, 0.10)
    assert _is(_px(f, 5, 5), "red")
    f = _frame(out, 1.50)
    assert _is(_px(f, 5, 5), "black") and _is(_px(f, W // 2, H // 2), "blue")
    f = _frame(out, 1.90)
    assert _is(_px(f, 5, 5), "black") and _is(_px(f, W // 2, H // 2), "black")
    f = _frame(out, 2.10)
    assert _is(_px(f, 5, 5), "green")
    assert _box(f, "blue") is None, "the V2 clip ended at 1.75s"
    # (b) the half-scale layer lands on the twin's rect, over red
    f = _frame(out, 0.60)
    p = LG.place(W, H, W, H, scale=0.5)
    box = _box(f, "blue")
    for a, b in zip(box, (p["x"], p["y"], p["bw"], p["bh"])):
        assert abs(a - b) <= 2, (box, p)
    assert _is(_px(f, 5, 5), "red"), "the base shows around the layer"
    # (c) the click and the cut to green are one instant
    onset = _onset_ms(_pcm(out))
    assert onset is not None and abs(onset - 2000) <= 25, onset


def test_a_layer_is_see_through_and_fades_in_over_the_base(tmp_path, monkeypatch, media_dir):
    """Opacity and an alpha fade are real alpha over the lane below, and a
    cropped layer is only its window — outside it, the base shows (the
    stage clips the element to the crop)."""
    _src(media_dir / "red.mp4", "red", 2000)
    _src(media_dir / "blue.mp4", "blue", 2000)
    assets = {"red": _asset("red", media_dir / "red.mp4", 2000),
              "blue": _asset("blue", media_dir / "blue.mp4", 2000)}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1), _track("v3", "video", 2)]
    clips = [_clip("A", "v1", "red", 0, 2000),
             _clip("C", "v2", "blue", 0, 2000,
                   ops=[{"op": "transform", "opacity": 0.5},
                        {"op": "fade", "in_ms": 1000, "out_ms": 0}]),
             # a square crop on V3 over the right half of the frame
             _clip("D", "v3", "blue", 1500, 500,
                   ops=[{"op": "crop", "x": 0, "y": 0, "w": 90, "h": 180},
                        {"op": "transform", "tx": 100}])]
    out, _ = _render(tmp_path, monkeypatch, tracks, clips, assets)
    # at 0.5s the fade is half way and the opacity halves it again: ~25% blue
    r, g, b = _px(_frame(out, 0.5), 5, 5)
    assert 150 < r < 215 and 30 < b < 110, (r, g, b)
    # at 1.2s the fade is done: 50% blue over red
    r, g, b = _px(_frame(out, 1.2), 5, 5)
    assert 90 < r < 160 and 90 < b < 160, (r, g, b)
    # the cropped window on V3: an opaque blue strip 100px right of centre,
    # and NO black bars beside it — the half-blue V2 over red shows there
    f = _frame(out, 1.75)
    ww, wh = LG.fit_decrease(90, 180, W, H)
    p = LG.place(W, H, ww, wh, tx=100)
    assert _is(_px(f, p["x"] + ww // 2, H // 2), "blue")
    r, g, b = _px(f, p["x"] - 20, H // 2)
    assert r > 90 and b > 90, "the lane below shows beside a cropped layer, not black"


def test_an_upper_lane_clip_brings_its_sound_and_lengthens_the_cut(tmp_path, monkeypatch, media_dir):
    """The V2 clip's own audio is in the mix at its timeline time, and a V2
    clip running past the base's end extends the cut over black."""
    _src(media_dir / "red.mp4", "red", 1000)
    _src(media_dir / "blue.mp4", "blue", 1000, tone=1000)
    assets = {"red": _asset("red", media_dir / "red.mp4", 1000),
              "blue": _asset("blue", media_dir / "blue.mp4", 1000)}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1)]
    clips = [_clip("A", "v1", "red", 0, 1000),
             _clip("C", "v2", "blue", 1500, 1000,
                   ops=[{"op": "transform", "scale": 0.5}])]
    out, _ = _render(tmp_path, monkeypatch, tracks, clips, assets)
    assert abs(_duration_ms(out) - 2500) <= 60
    f = _frame(out, 1.25)
    assert _is(_px(f, 5, 5), "black") and _box(f, "blue") is None
    f = _frame(out, 2.0)
    assert _is(_px(f, 5, 5), "black") and _is(_px(f, W // 2, H // 2), "blue")
    onset = _onset_ms(_pcm(out), thresh=3000)
    assert onset is not None and abs(onset - 1500) <= 40, onset


def test_a_muted_upper_lane_is_still_seen_but_not_heard(tmp_path, monkeypatch, media_dir):
    _src(media_dir / "red.mp4", "red", 1000)
    _src(media_dir / "blue.mp4", "blue", 1000, tone=1000)
    assets = {"red": _asset("red", media_dir / "red.mp4", 1000),
              "blue": _asset("blue", media_dir / "blue.mp4", 1000)}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1, muted=True)]
    clips = [_clip("A", "v1", "red", 0, 1000), _clip("C", "v2", "blue", 0, 1000)]
    out, _ = _render(tmp_path, monkeypatch, tracks, clips, assets)
    assert _is(_px(_frame(out, 0.5), 5, 5), "blue")
    assert _onset_ms(_pcm(out), thresh=3000) is None


def test_a_cut_with_no_upper_lane_still_copies_the_picture(tmp_path, monkeypatch, media_dir):
    """The composite only opens for a lane above the base: a V1-only cut keeps
    its one-copy assembly and never re-encodes the picture at the end."""
    from handlers import render
    import media
    _src(media_dir / "red.mp4", "red", 1000)
    assets = {"red": _asset("red", media_dir / "red.mp4", 1000)}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1)]
    clips = [_clip("A", "v1", "red", 0, 1000)]
    seen = []
    real = media.run_ff
    monkeypatch.setattr(media, "run_ff", lambda args, label="", *a, **k: (
        seen.append((label, list(args))), real(args, label, *a, **k))[1])
    out, meta = _render(tmp_path, monkeypatch, tracks, clips, assets)
    assert meta["layers"] == 0
    assert not any("overlay=" in " ".join(a) for _, a in seen)
    assert _is(_px(_frame(out, 0.5), 5, 5), "red")
    del render


def test_a_dissolve_on_an_upper_lane_comes_from_the_held_frame(tmp_path, monkeypatch, media_dir):
    """The stage's dissolve on any lane: the incoming layer's alpha ramps up
    from the cut over the outgoing clip held on its last frame (`heldFor`),
    so the lane below never shows through a dissolve between touching clips."""
    _src(media_dir / "red.mp4", "red", 2000)
    _src(media_dir / "blue.mp4", "blue", 1000)
    _src(media_dir / "green.mp4", "green", 1000)
    assets = {"red": _asset("red", media_dir / "red.mp4", 2000),
              "blue": _asset("blue", media_dir / "blue.mp4", 1000),
              "green": _asset("green", media_dir / "green.mp4", 1000)}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1)]
    xf = {"type": "xfade", "dur_ms": 500}
    clips = [_clip("A", "v1", "red", 0, 2000),
             _clip("B", "v2", "blue", 0, 1000, ops=[{"op": "transform", "scale": 0.5}]),
             _clip("G", "v2", "green", 1000, 1000, transition_in=xf,
                   ops=[{"op": "transform", "scale": 0.5}])]
    out, _ = _render(tmp_path, monkeypatch, tracks, clips, assets)
    # half way through the dissolve: blue and green, and no red under them
    r, g, b = _px(_frame(out, 1.25), W // 2, H // 2)
    assert r < 90 and g > 50 and b > 50, (r, g, b)
    assert _is(_px(_frame(out, 1.75), W // 2, H // 2), "green")
    assert _is(_px(_frame(out, 1.75), 5, 5), "red")


def test_the_stems_carry_a_layer_s_sound_in_its_lane_s_stem(tmp_path, monkeypatch, media_dir):
    """D/M/E stems with a lane above the base: the V2 clip's sound is in the
    DIALOGUE stem (a picture lane's sound is dialogue, as V1's is) at its
    timeline time and nowhere else, the music lane's cue is in MUSIC only, and
    the effects stem — which nothing feeds — is silence."""
    _src(media_dir / "red.mp4", "red", 3000)
    _src(media_dir / "blue.mp4", "blue", 1000, tone=1000)
    _click(str(media_dir / "click.m4a"), 3000, 2200)
    assets = {"red": _asset("red", media_dir / "red.mp4", 3000),
              "blue": _asset("blue", media_dir / "blue.mp4", 1000),
              "click": {**_asset("click", media_dir / "click.m4a", 3000), "b2_key": "k/click.m4a"}}
    tracks = [_track("v1", "video", 0), _track("v2", "video", 1),
              _track("a1", "audio", 2, stem="music")]
    clips = [_clip("A", "v1", "red", 0, 3000),
             _clip("C", "v2", "blue", 800, 1000, ops=[{"op": "transform", "scale": 0.5}]),
             _clip("K", "a1", "click", 0, 3000)]
    got = _render(tmp_path, monkeypatch, tracks, clips, assets, payload={"stems": True},
                  everything=True)
    stems = {m["stem"]: got["files"][k] for k, m in got["assets"] if m and m.get("stem")}
    assert set(stems) == {"dialogue", "music", "effects"}
    d, m, e = (_pcm(stems[s]) for s in ("dialogue", "music", "effects"))
    onset = _onset_ms(d, thresh=3000)
    assert onset is not None and abs(onset - 800) <= 40, onset
    assert _onset_ms(d, after_ms=1900, thresh=3000) is None, "the click is not dialogue"
    onset = _onset_ms(m, thresh=3000)
    assert onset is not None and abs(onset - 2200) <= 25, "the tone is not music"
    assert _onset_ms(e, thresh=3000) is None
