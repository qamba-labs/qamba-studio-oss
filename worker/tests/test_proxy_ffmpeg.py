"""The editor's preview proxy, through the real ffmpeg.

A proxy is only useful if the editor can treat it as the SAME media: every
trim point, frame index and seek it makes against the proxy has to mean the
same instant in the original, because the render reads the original. So
these pin the frames and their timestamps (no fps filter, ever), the length
and the aspect ratio — and that the size, codec and GOP are what makes a
heavy upload scrub well. Skipped when ffmpeg is absent.
"""
import json
import os
import shutil
import subprocess
import tempfile

import pytest

import media

HAVE_FF = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None
needs_ff = pytest.mark.skipif(not HAVE_FF, reason="ffmpeg not installed")


def _ff(*args):
    r = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-y", *args],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return r


def _src(path, size, rate="30000/1001", seconds=2, vcodec=("-c:v", "libx264", "-pix_fmt", "yuv420p"),
         audio=True):
    args = ["-f", "lavfi", "-i", f"testsrc=size={size}:rate={rate}:duration={seconds}"]
    if audio:
        args += ["-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}"]
    _ff(*args, *vcodec, *(["-c:a", "pcm_s16le" if path.endswith(".mov") else "aac"] if audio else []),
        "-shortest", path)


def _streams(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", path],
                         capture_output=True, text=True).stdout
    return json.loads(out)["streams"]


def _video(path):
    return next(s for s in _streams(path) if s["codec_type"] == "video")


def _frames(path, extra=()):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", *extra,
                          "-show_entries", "frame=pts_time,key_frame", "-of", "json", path],
                         capture_output=True, text=True).stdout
    return json.loads(out)["frames"]


# ---- the decision (pure) ---------------------------------------------------

def _info(w, h, vcodec="h264", pix="yuv420p", br=8_000_000):
    return {"width": w, "height": h, "vcodec": vcodec, "pix_fmt": pix, "bit_rate": br}


@pytest.mark.parametrize("info,why", [
    (_info(1920, 1080), None),
    (_info(1080, 1920), None),                       # portrait 1080p is 1080p
    (_info(1280, 704, "vp9"), None),
    (_info(3840, 2160), "above 1080p"),
    (_info(1440, 2560), "above 1080p"),
    (_info(1920, 1080, "prores", "yuv422p10le"), "prores is not a codec"),
    (_info(1920, 1080, "hevc"), "hevc is not a codec"),
    (_info(1920, 1080, "h264", "yuv422p10le"), "yuv422p10le H.264"),
    (_info(1920, 1080, br=90_000_000), "Mbps is heavy"),
    ({"width": None, "height": None}, None),         # an audio file, or no video
])
def test_which_uploads_get_a_proxy(info, why):
    r = media.proxy_reason(info)
    assert (r is None) if why is None else (why in r), r


# ---- the transcode (real ffmpeg) -------------------------------------------

@needs_ff
def test_a_1440p_upload_becomes_a_1080p_h264_proxy_of_the_same_frames():
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "s.mp4"), os.path.join(d, "p.mp4")
        _src(src, "2560x1440")
        media.make_proxy(src, out)
        v = _video(out)
        assert (v["codec_name"], v["pix_fmt"]) == ("h264", "yuv420p")
        assert (v["width"], v["height"]) == (1920, 1080)
        assert v["r_frame_rate"] == _video(src)["r_frame_rate"]
        # THE contract: the same frames at the same timestamps. An fps filter
        # (or -r) would add or drop frames, and a trim point made against the
        # proxy would then name a different instant in the original.
        a, b = _frames(src), _frames(out)
        assert len(a) == len(b)
        assert all(abs(float(x["pts_time"]) - float(y["pts_time"])) < 0.002 for x, y in zip(a, b))
        # A keyframe at least every 12 frames, so a seek lands on one fast.
        keys = [i for i, f in enumerate(b) if int(f["key_frame"])]
        assert keys[0] == 0 and max(n - m for m, n in zip(keys, keys[1:] + [len(b)])) <= 12
        assert any(s["codec_type"] == "audio" and s["codec_name"] == "aac" for s in _streams(out))


@needs_ff
def test_a_portrait_upload_keeps_its_shape():
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "s.mp4"), os.path.join(d, "p.mp4")
        _src(src, "1440x2560", audio=False)
        media.make_proxy(src, out)
        v = _video(out)
        assert (v["width"], v["height"]) == (1080, 1920)
        assert not any(s["codec_type"] == "audio" for s in _streams(out))


@needs_ff
def test_prores_is_transcoded_at_its_own_size_with_even_edges():
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "s.mov"), os.path.join(d, "p.mp4")
        _src(src, "999x563", rate="25", vcodec=("-c:v", "prores_ks", "-profile:v", "2"))
        info = media.probe(src)
        assert info["vcodec"] == "prores" and media.proxy_reason(info)
        media.make_proxy(src, out)
        v = _video(out)
        assert v["codec_name"] == "h264" and v["width"] % 2 == 0 and v["height"] % 2 == 0
        assert v["height"] == 562 and abs(v["width"] / v["height"] - 999 / 563) < 0.005
        assert len(_frames(src)) == len(_frames(out))


@needs_ff
def test_a_rotated_phone_clip_is_not_squashed():
    # Stored 2560x1440 with a 90-degree display rotation: ffmpeg autorotates
    # BEFORE the scale filter, so a scale computed from the stored dimensions
    # would squash a portrait picture into a landscape frame.
    with tempfile.TemporaryDirectory() as d:
        raw, src, out = (os.path.join(d, n) for n in ("r.mp4", "s.mp4", "p.mp4"))
        _src(raw, "2560x1440", audio=False)
        r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-display_rotation:v:0", "90",
                            "-i", raw, "-c", "copy", src], capture_output=True, text=True)
        if r.returncode != 0:
            pytest.skip("this ffmpeg cannot write a display rotation")
        media.make_proxy(src, out)
        v = _video(out)
        assert (v["width"], v["height"]) == (1080, 1920)


def test_the_render_never_reads_a_proxy():
    # The one rule a proxy must not break: the delivered cut is made from the
    # original. Nothing that renders may know the key exists.
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for rel in ("handlers/render.py", "handlers/post.py", "handlers/blocks.py"):
        src = open(os.path.join(here, rel)).read()
        if rel == "handlers/post.py":   # gc_sweep keeps the object alive — reading, not rendering
            src = src.replace("proxy:meta->>proxy_key", "")
        assert "proxy_key" not in src, rel
