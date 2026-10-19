"""asset_ingest — ffprobe dims/duration/bytes + waveform peaks into
assets.meta so the timeline renders waveforms without client-side decoding.
CPU lane; runs for every uploaded/imported media asset.
"""
import json
import os

import media
import sb
from status import log


def _proxy(job, aid, local, info):
    """The editor's preview proxy (media.make_proxy) when the original is one
    it plays badly, as the meta keys to record — or None. Best effort: with no
    proxy the editor plays the original, which is what it always did. The
    RENDER never reads it (src/lib/previewProxy.ts has the contract)."""
    reason = media.proxy_reason(info)
    if not reason:
        return None
    import tempfile
    fd, out = tempfile.mkstemp(suffix=".mp4")
    os.close(fd)
    try:
        sb.job_progress(job["id"], 0.75, note=f"proxy — {reason}")
        media.make_proxy(local, out, audio=info.get("has_audio"),
                         cancel_check=lambda: sb.cancel_requested(job["id"]))
        key = f"proxies/{aid}.mp4"
        media.b2_put(out, key, content_type="video/mp4")
        return {"proxy_key": key, "proxy_reason": reason}
    except InterruptedError:
        raise
    except Exception as e:  # noqa: BLE001 — a missing proxy must not fail an ingest
        log(f"ingest: no proxy for {aid} ({reason}): {e}")
        return None
    finally:
        try:
            os.remove(out)
        except OSError:
            pass


def handle_asset_ingest(job):
    aid = (job.get("payload") or {}).get("asset_id")
    if not aid:
        raise ValueError("asset_ingest payload missing asset_id")
    asset = sb.asset_by_id(aid)
    if not asset:
        raise ValueError(f"asset {aid} not found")

    local = f"/tmp/ingest_{job['id']}{os.path.splitext(asset['b2_key'])[1] or ''}"
    media.b2_get(asset["b2_key"], local)
    try:
        info = media.probe(local)
        sb.job_progress(job["id"], 0.5, note="probed")
        meta = dict(asset.get("meta") or {})
        if asset["kind"] in ("audio", "video") and info["has_audio"]:
            peaks, bucket_ms = media.waveform(local)
            meta["peaks"] = peaks
            # The exact bucket length, so the lane can draw a clip's own
            # window of the peaks rather than the head of the file.
            if bucket_ms:
                meta["peaks_ms"] = bucket_ms
        # The timeline's filmstrip (src/lib/filmstrip.ts): best effort.
        if asset["kind"] == "video" and info["width"]:
            strip = media.filmstrip_meta(local, f"filmstrips/{aid}.jpg", info["duration_ms"])
            if strip:
                meta["filmstrip"] = strip
        patch = {
            "bytes": info["bytes"],
            "duration_ms": info["duration_ms"],
            "meta": meta,
        }
        if info["width"]:
            patch["width"], patch["height"] = info["width"], info["height"]
        if info["fps"]:
            patch["fps"] = info["fps"]
        sb.patch(f"assets?id=eq.{aid}", patch)
        # The preview proxy LAST, and as a patch of its own: a 4K upload's
        # transcode takes minutes, and its length, waveform and filmstrip
        # should not wait for it.
        if asset["kind"] == "video":
            proxied = _proxy(job, aid, local, info)
            if proxied:
                meta = {**meta, **proxied}
                sb.patch(f"assets?id=eq.{aid}", {"meta": meta})
        sb.job_done(job["id"], output_asset_id=aid)
        log(f"JOB DONE ingest {asset['b2_key']} "
            f"({info['duration_ms']}ms, peaks={'peaks' in meta}, proxy={'proxy_key' in meta})")
    finally:
        try:
            os.remove(local)
        except OSError:
            pass
