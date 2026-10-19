"""The clip filmstrip sprite, through the real ffmpeg.

The browser windows this sprite by arithmetic alone (src/lib/filmstrip.ts):
tile i is the frame at i x interval_ms, and the tiles sit in ONE row at
160x90. If the row is a different width, or holds a different number of
tiles, every clip on the timeline shows frames from the wrong moment — so
these pin the geometry against a video whose frame counter is burned in.

Skipped when ffmpeg is absent, so a laptop without it still runs the suite.
"""
import os
import shutil
import subprocess
import tempfile

import pytest

import media

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                reason="ffmpeg not installed")


def _video(path, seconds, size="640x360"):
    r = subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-y", "-f", "lavfi",
                        "-i", f"testsrc=size={size}:rate=24:duration={seconds}",
                        "-pix_fmt", "yuv420p", path], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def _dims(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                          "-show_entries", "stream=width,height", "-of", "csv=p=0", path],
                         capture_output=True, text=True).stdout.strip()
    w, h = out.split(",")
    return int(w), int(h)


@pytest.mark.parametrize("seconds,count", [(5, 5), (2.5, 3), (90, 60)])
def test_one_row_of_tiles_about_a_second_apart(seconds, count):
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "v.mp4"), os.path.join(d, "s.jpg")
        _video(src, seconds)
        info = media.filmstrip(src, out, int(seconds * 1000))
        assert info["count"] == count
        assert info["interval_ms"] == pytest.approx(seconds * 1000 / count, abs=0.01)
        assert _dims(out) == (media.FILMSTRIP_TILE_W * count, media.FILMSTRIP_TILE_H)


def test_a_portrait_source_is_letterboxed_into_the_tile():
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "v.mp4"), os.path.join(d, "s.jpg")
        _video(src, 3, size="360x640")
        info = media.filmstrip(src, out, 3000)
        assert _dims(out) == (media.FILMSTRIP_TILE_W * info["count"], media.FILMSTRIP_TILE_H)


def test_no_length_is_no_strip():
    assert media.filmstrip("/nonexistent.mp4", "/tmp/x.jpg", 0) is None


def test_filmstrip_meta_uploads_the_sprite_and_records_it(monkeypatch):
    put = []
    monkeypatch.setattr(media, "b2_put", lambda p, k, content_type=None: put.append(
        (k, content_type, os.path.getsize(p))))
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "v.mp4")
        _video(src, 4)
        meta = media.filmstrip_meta(src, "blocks/E1/001/strip_j.jpg", 4000)
    assert meta == {"key": "blocks/E1/001/strip_j.jpg", "count": 4, "interval_ms": 1000.0,
                    "w": media.FILMSTRIP_TILE_W, "h": media.FILMSTRIP_TILE_H}
    assert put and put[0][0] == meta["key"] and put[0][1] == "image/jpeg" and put[0][2] > 0


def test_a_failed_upload_is_no_strip_and_leaves_no_temp_file(monkeypatch):
    # Best effort: a strip is never the thing that fails an ingest or a render.
    made = []
    real = tempfile.mkstemp

    def track(*a, **k):
        fd, p = real(*a, **k)
        made.append(p)
        return fd, p

    def boom(*_a, **_k):
        raise OSError("bucket unreachable")

    monkeypatch.setattr(tempfile, "mkstemp", track)
    monkeypatch.setattr(media, "b2_put", boom)
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "v.mp4")
        _video(src, 2)
        assert media.filmstrip_meta(src, "filmstrips/a.jpg", 2000) is None
    assert made and not any(os.path.exists(p) for p in made)


def test_every_writer_of_a_strip_is_one_the_sweep_keeps_alive():
    # gc_sweep deletes any bucket object no asset row names. A strip is named on
    # its asset's META, so the sweep has to read that path — and every writer
    # has to record it there, or the sweep collects the sprite a week later and
    # the lane quietly goes back to the placeholder.
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    post = open(os.path.join(here, "handlers", "post.py")).read()
    assert "meta->filmstrip->>key" in post
    ingest = open(os.path.join(here, "handlers", "ingest.py")).read()
    assert 'meta["filmstrip"] = strip' in ingest and "filmstrip_meta(" in ingest
    blocks = open(os.path.join(here, "handlers", "blocks.py")).read()
    assert blocks.count("filmstrip_meta(") == 1 and '"filmstrip": strip' in blocks
