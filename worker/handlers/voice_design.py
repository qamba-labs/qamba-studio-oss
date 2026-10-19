"""voice_design — new ElevenLabs voices from a written description.

Two actions on one kind, because the second needs the first's ids:

  design  three previews of voices generated from `voice_description`, each
          saved as an `audio` asset of this job (meta.generated_voice_id), so
          a caller lists them by `assets?source_job_id=eq.<job>`
  save    keeps one preview (`generated_voice_id`) as an ordinary ElevenLabs
          voice; the id is written to the job's `output_key` as
          `elevenlabs-voice:<voice_id>` and onto a registered asset's meta

An api-lane job for the reason `voice_clone` is one: the provider key never
leaves the pod, and the caller reads a durable row instead of holding a
connection open for the minute a design takes.
"""
import os

import media
import sb
import voice_design as VD
from status import log


def resolve_kind(kind):
    return {"voice_design": handle_voice_design}[kind]


def handle_voice_design(job):
    payload = job.get("payload") or {}
    action = str(payload.get("action") or "design")
    if action == "save":
        vid = VD.save(payload)
        sb.job_done(job["id"], output_key=f"elevenlabs-voice:{vid}",
                    progress_note=f"saved as ElevenLabs voice {vid}")
        log(f"JOB DONE voice_design save -> {vid}")
        return
    if action != "design":
        raise ValueError(f"voice_design action {action!r} is not design or save")

    sb.job_progress(job["id"], 0.2, note="designing three voices")
    previews, text, credits = VD.design(payload)
    first = None
    for i, p in enumerate(previews):
        key = f"audio/voice_design/{job['id']}/{i}.mp3"
        local = f"/tmp/vd_{job['id']}_{i}.mp3"
        with open(local, "wb") as f:
            f.write(p["audio"])
        try:
            dur = media.probe(local).get("duration_ms") or int(float(p.get("duration_s") or 0) * 1000)
            media.b2_put(local, key, content_type="audio/mpeg", ai="generated")
            asset = sb.register_asset(
                key, "audio", project_id=job.get("project_id"), content_type="audio/mpeg",
                source_job_id=job["id"], duration_ms=int(dur or 0), origin="generated",
                meta={"kind_hint": "voice_design_preview", "provider": "elevenlabs",
                      "generated_voice_id": p["generated_voice_id"], "index": i,
                      "voice_description": payload.get("voice_description"),
                      "model_id": payload.get("model_id") or VD.DEFAULT_MODEL,
                      "seed": payload.get("seed"), "text": text},
                tags=["voice_design"])
            first = first or asset
        finally:
            try:
                os.remove(local)
            except OSError:
                pass
    if credits is not None:
        rate = float(os.environ.get("ELEVENLABS_USD_PER_CREDIT") or 0.00003)
        sb.record_cost(job, credits * rate, "api_generation", provider="elevenlabs:voice_design",
                       quantity=credits, unit="credits",
                       note=f"character-cost header × ${rate}/credit", estimate=True)
    sb.job_done(job["id"], output_asset_id=first["id"], output_key=first.get("b2_key"),
                progress_note=f"{len(previews)} previews")
    log(f"JOB DONE voice_design -> {len(previews)} previews")
