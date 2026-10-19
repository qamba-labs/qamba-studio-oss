"""asset_ingest end to end on a real file: the length, waveform and filmstrip
land in ONE patch, and the preview proxy in a SECOND — a 4K upload's
transcode takes minutes, and the rest must not wait for it. A proxy that
fails costs the proxy, never the ingest. Skipped when ffmpeg is absent."""
import os
import shutil
import subprocess
import tempfile

import pytest

import media
import sb
from handlers import ingest

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


def _run(monkeypatch, size, *, proxy_fails=False):
    d = tempfile.mkdtemp()
    src = os.path.join(d, "up.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    f"testsrc=size={size}:rate=24:duration=2", "-f", "lavfi", "-i",
                    "sine=duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest", src],
                   check=True)
    asset = {"id": "a1", "kind": "video", "b2_key": "library/up.mp4", "meta": {"original_name": "up.mp4"}}
    patches, puts, done = [], [], []
    monkeypatch.setattr(sb, "asset_by_id", lambda aid: asset)
    monkeypatch.setattr(sb, "job_progress", lambda *a, **k: None)
    monkeypatch.setattr(sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(sb, "patch", lambda path, body: patches.append((path, body)))
    monkeypatch.setattr(sb, "job_done", lambda jid, **k: done.append(k))
    monkeypatch.setattr(media, "b2_get", lambda key, local: shutil.copy(src, local))
    monkeypatch.setattr(media, "b2_put", lambda p, key, content_type=None: puts.append(
        (key, content_type, os.path.getsize(p))))
    if proxy_fails:
        def boom(*_a, **_k):
            raise media.FfmpegError("disk full")
        monkeypatch.setattr(media, "make_proxy", boom)
    ingest.handle_asset_ingest({"id": "j1", "payload": {"asset_id": "a1"}})
    shutil.rmtree(d, ignore_errors=True)
    return patches, puts, done


def test_a_heavy_upload_gets_its_proxy_in_a_second_patch(monkeypatch):
    patches, puts, done = _run(monkeypatch, "2560x1440")
    assert len(patches) == 2 and done == [{"output_asset_id": "a1"}]
    first, second = patches[0][1], patches[1][1]
    assert first["duration_ms"] >= 1900 and first["width"] == 2560
    assert "filmstrip" in first["meta"] and "peaks" in first["meta"]
    assert "proxy_key" not in first["meta"]
    assert second["meta"]["proxy_key"] == "proxies/a1.mp4"
    assert "above 1080p" in second["meta"]["proxy_reason"]
    # The second patch carries the WHOLE meta — the strip and peaks survive it.
    assert {"filmstrip", "peaks", "original_name"} <= set(second["meta"])
    assert [k for k, *_ in puts] == ["filmstrips/a1.jpg", "proxies/a1.mp4"]


def test_a_light_upload_gets_no_proxy(monkeypatch):
    patches, puts, _ = _run(monkeypatch, "1280x720")
    assert len(patches) == 1 and "proxy_key" not in patches[0][1]["meta"]
    assert [k for k, *_ in puts] == ["filmstrips/a1.jpg"]


def test_a_failed_proxy_costs_the_proxy_not_the_ingest(monkeypatch):
    patches, puts, done = _run(monkeypatch, "2560x1440", proxy_fails=True)
    assert len(patches) == 1 and done
    assert "proxy_key" not in patches[0][1]["meta"]
