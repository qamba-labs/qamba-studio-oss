#!/usr/bin/env python3
"""Generate the model catalogue this build bundles.

The single source of truth for the model pickers, the frame grids and the
worker's own graph resolution. Local rows DERIVE from
`infra/model_map.full.json` — a row's `local_files` fragment is exactly what
`worker/resolve.py` consumes — so a model cannot be offered under a name the
renderer will not resolve.

IT USED TO BE A DATABASE TABLE. The cloud build upserted these rows into
Postgres and every browser fetched them, which meant a control stayed
invisible until somebody remembered to run this script against production.
Here the catalogue is a fact about the BUILD, so it is generated into a
TypeScript module and imported: `src/lib/modelCatalog.gen.ts`, read through
`src/lib/catalog.ts`.

The three guards survive the move, because each of their failures is silent: a
catalog id that mistranslates to its model_map key ships a picker whose payload
the worker cannot resolve; a LoRA key the entry does not declare is dropped by
the worker with a log line nobody reads; and two rows of one kind sharing a
`sort` list in an order nothing decides.

    python3 scripts/gen_model_catalog.py            # write + report
    python3 scripts/gen_model_catalog.py --check    # report only, exit 1 on drift
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "src", "lib", "modelCatalog.gen.ts")

with open(os.path.join(ROOT, "infra", "model_map.full.json")) as f:
    AWS = json.load(f)["full"]

# The three aspect grids the UI offers, per size tier (pixel budgets match
# src/lib/models.js; H3 dims snap to 32 in resolve).
SIZES = [
    {"id": "480p", "label": "480p", "dims": {"16:9": [832, 480], "9:16": [480, 832], "1:1": [640, 640]}},
    # 720p is NOT 720 pixels tall here, and that is the point. 720 is illegal on
    # every `dim_step` 32 model, so it was rounded — and 720/32 is exactly 22.5,
    # the one boundary where the browser's `Math.round` (736) and the worker's
    # ties-to-even `round` (704) disagree. A render that named its size got 736
    # and one that let `handle_clip_gen` default got 704, so a chain came back
    # 16px shorter than the blocks either side of it and the timeline padded the
    # difference in as black bars. 736 is legal at step 32, it is in
    # H3_NATIVE_DIMS (so H3 does not rescale it internally), and it is what
    # H3_IMAGE_SIZES below already uses for 16:9.
    {"id": "720p", "label": "720p", "dims": {"16:9": [1280, 736], "9:16": [736, 1280], "1:1": [960, 960]}},
    {"id": "1080p", "label": "1080p", "maxFrames": 81,
     "dims": {"16:9": [1920, 1088], "9:16": [1088, 1920], "1:1": [1440, 1440]}},
]
#: A model that runs on the machine in front of you costs electricity, which
#: this build does not try to put a number on. The shape is kept so a picker
#: written against `pricing` still has something to read.
GPU_PRICING = {"note": "runs on this machine"}

rows = []

def row(id, family, display_name, kind, provider, **kw):
    r = {"id": id, "family": family, "display_name": display_name, "kind": kind,
         "provider": provider, "modes": [], "pricing": {}, "capabilities": {},
         "enabled": True, "sort": 100}
    r.update(kw)
    # `refine` is DERIVED from model_map, never hand-written per row — the same
    # rule `defaultNegative` follows, and for the same reason: refinement is
    # orthogonal to what distinguishes these rows, so it is declared once on
    # each entry and six hand-copied `"refine": True`s would drift the day a
    # seventh H3 row lands. A picker toggle that is offered where resolve()
    # would raise is worse than no toggle.
    if (r.get("local_files") or {}).get("refine"):
        r["capabilities"]["refine"] = True
    # Same rule for the OTHER second pass. They are alternatives — resolve()
    # refuses both at once — so a surface offering these must offer them as a
    # choice, not two checkboxes.
    if (r.get("local_files") or {}).get("split_pass"):
        r["capabilities"]["splitPass"] = True
    # The THIRD second pass (resolve._splice_h3_latent_upscale): a learned
    # latent resize between a small first pass and a short full-size tail.
    # The only one PDD can run — the other two invent sigmas off its grid.
    if (r.get("local_files") or {}).get("latent_upscale"):
        r["capabilities"]["latentUpscale"] = True
    rows.append(r)

# The video side stacks adapters now too (model_map's `style_loras` on the H3
# entries + resolve.lora_stack), so a concept LoRA is a PICK on H3 rather than
# a checkpoint variant of its own — they combine, which is the whole point of a
# concept LoRA, and four of them would otherwise have meant eight near-identical
# rows in this picker. A style variant that really does replace the checkpoint
# still gets its own model_map entry rather than a pick here.
#
# What does NOT happen here, unlike images: no trigger is ever prepended. An H3
# prompt is the compiled three-field envelope (invariant #6) and pasting a bare
# sentence in front of it corrupts the format the model reads, so each author's
# phrasing lives in the hint and belongs inside the shot description.
# `partial` = ComfyUI cannot reshape some of this adapter's tensors onto H3 and
# skips them. The render SUCCEEDS and the rest of the LoRA applies — but it logs
# one `ERROR lora …` line per skipped tensor, which reads like a failed job and,
# worse, buries a real LoRA error in the noise. Measured off the safetensors
# headers (lora_A input width vs the base layer's) and confirmed on a live
# render: a clip stacking two such adapters logged exactly 100 errors, all
# adaln_proj, 50 from each, and nothing else — then finished clean.
#
# The skipped part is RECOVERABLE: `scripts/convert_h3_adaln_lora.py`
# rewrites a table-layout adapter for the full layout (one sibling per trunk,
# which model_map then names mode-keyed). Clear `partial` on a row only once
# model_map names its converted siblings AND a render logs no `ERROR lora`
# for it.
ADALN_PARTIAL = ("Part of this adapter (its 50 AdaLN modulation tensors) does "
                 "not fit H3's layout and is skipped; the 400 attention/MLP "
                 "tensors apply, so the style still lands and the render "
                 "completes.")
H3_LORAS = [
    # The SECOND craft adapter (2026-09-01): Jojocodex's Camera Motion LoRA,
    # cinematography the base model is weakest at. Header-probed like every
    # H3 adapter here — 416 tensors, rank 16 F16, diffusers naming, NO
    # adaln_proj (the author pruned them and says so in the metadata), widths
    # matching H3's real layout — the clean profile: applies whole, logs
    # nothing. Its trigger `camera motion` is PLACED at the head of the
    # compiled description (model_map `lora_triggers`);
    # `handlers.blocks` adds it to any block whose shots move the camera
    # (`params.camera_motion`, stamped at plan time like `fight`).
    {"key": "camera", "label": "Camera Motion", "strength": 0.9,
     "trigger": "camera motion",
     "hint": "Adds the moves H3 is weakest at. Strong: push-in / dolly in, "
             "pull-back / dolly out, handheld tracking. Good: orbit, aerial "
             "drone, crane / tilt, push-in-then-pull-back, macro. Weak: pan "
             "(sparse data — pair it with another move). Say the move in "
             "the shot prose ('slow push-in', 'dynamic handheld following the "
             "action'); the trigger is placed for you. Author: 0.8 gentle, "
             "1.0 pronounced, above 1.2 the picture destabilises. Trained on "
             "fl2va (Comfy-Org build); r2v is outside the author's tests, as "
             "combat's was. Applied automatically to blocks whose camera "
             "lines move."},
    # Header-probed at 416 tensors,
    # diffusers naming, rank 16, no adaln_proj: the clean profile, applies
    # whole, logs nothing. Not `partial`.
    #
    # NO `trigger` KEY, DELIBERATELY. This adapter's triggers are GRADUATED —
    # the author says to start with none ("No Trigger for maximum anatomical
    # accuracy"), rising to `prfight2` and then `prfight2, prfin1`.
    # A token placed at the head of every render would pin the intensity to one
    # rung and take the choice away from the shot — so the escalation is
    # written into the description, which is where the author puts it too.
    {"key": "combat", "label": "Combat Base V2",
     "hint": "Fight choreography, impact and stunt physics: strikes carry "
             "momentum when they miss, hit reactions persist and accumulate, "
             "and falls have real trajectories. Also lifts DIALOGUE scenes "
             "(author measures +19.5% in-shot motion, +34.2% audio RMS). It "
             "does NOT choreograph for you — say who strikes first, where it "
             "lands, how the other reacts and why the next move follows. "
             "Escalate by writing the tokens into the shot: none (steadiest "
             "anatomy) -> 'prfight2' (higher intensity) -> 'prfight2, prfin1' "
             "(heavy finisher). Those are V2's tokens — the lower half of the "
             "model page still describes V1 and names prfight1/prslow1, which "
             "this file was not trained on. In a shot with both, finish the "
             "action before the dialogue or motion reverts to the base "
             "model's slower feel. Author tested FL2VA only (i2v/t2v/flf), so "
             "r2v is out of distribution, and warns that HIGH weights cost "
             "H3's own fluidity — sped-up motion, blur, attacks that never "
             "recover. SAMPLER MATTERS MORE HERE THAN ANYWHERE ELSE: the "
             "author says to check it first when the LoRA looks muddy, and "
             "names res_multistep+simple or euler+beta. Plain MiniMax H3 "
             "already ships the first of those; every TURBO row replaces the "
             "sampler outright with the distillation's own at 6 steps, which "
             "is neither. On a turbo row this adapter has come back with "
             "ghosting; its motion and sharpness gains were measured on plain "
             "H3, not on turbo."},
]
# A pick is not necessarily a FILE — an adapter published as a pair splices
# twice — so the real ceiling is the MODEL chain and VRAM rather than this
# number, which is only what the picker will let you choose at once.
H3_MAX_LORAS = 4

# --- local video (files from model_map) ------------------------------------
# The H3 video family occupies sort 9-12, in this order: turbo, base, PDD,
# lightx2v. PDD and lightx2v
# were each ADDED AT a number another row already held (10 and 11), and
# `catalog.ts` orders on `sort` alone with no tiebreak — so each of those pairs
# came back in whatever order the query plan produced. Fixed by shifting the
# incumbents down, which is what the image block's own comment already
# describes doing. A new row here takes 16, or takes its slot and shifts
# everything below it; it does not share one.
mm = AWS["models"]
SOL_NOTE = ("The full 20-step model with NVIDIA's Sol Engine speed-ups "
            "(sparse attention and a step cache): the plain row's look about "
            "2.4x faster — an 8s 1280x704 clip in 119s against 286s on the "
            "studio GPU. No distillation, so concept LoRAs behave as they do "
            "on the plain row.")
row("h3-local", "minimax-h3", "MiniMax H3 (local)", "video", "local",
    modes=list(mm["minimax-h3"]["modes"].keys()), sizes=SIZES, max_seconds=15,
    fps=24, frame_base=17, frame_rem=5, dim_step=32, pricing=GPU_PRICING,
    capabilities={"audio": True, "multiRef": 9, "refVideos": 3, "refAudios": 3,
                  "flf": True, "videoEdit": True, "attribution": "MiniMax H3",
                  "styleLoras": H3_LORAS, "maxLoras": H3_MAX_LORAS},
    local_files=mm["minimax-h3"], sort=10)
# Sol = the same 20-step checkpoints with NVIDIA's Sol Engine inference
# optimisations (2026-08-03): Sol-Attn sparse attention plus a cross-step
# cache, both core ComfyUI nodes since 0.46 (resolve.py's `sol` splice). No
# distillation and no LoRA, so it keeps the full model's look — the speed-up
# comes from skipping work the schedule does not need.
row("minimax-h3-sol-local", "minimax-h3", "MiniMax H3 · Sol", "video", "local",
    modes=list(mm["minimax-h3-sol"]["modes"].keys()), sizes=SIZES, max_seconds=15,
    fps=24, frame_base=17, frame_rem=5, dim_step=32, pricing=GPU_PRICING,
    capabilities={"audio": True, "multiRef": 9, "refVideos": 3, "refAudios": 3,
                  "flf": True, "videoEdit": True, "attribution": "MiniMax H3",
                  "note": SOL_NOTE,
                  "styleLoras": H3_LORAS, "maxLoras": H3_MAX_LORAS},
    local_files=mm["minimax-h3-sol"], sort=16)
# Turbo = the same checkpoints with a step-distillation LoRA and its own
# sampler (Larryvrh/ComfyUI-MiniMax-H3-Turbo), 20 steps -> 6. Orthogonal to
# style, hence the pairing: every style variant can have a turbo twin, and
# each twin is a model_map entry + a row here and nothing else.
TURBO_NOTE = ("Step-distilled: 6 steps instead of 20. Needs the "
              "MiniMaxH3TurboSampler node. Author's guidance is 6-8 steps; "
              "below 6 fast motion can smear.")
row("h3-turbo-local", "minimax-h3", "MiniMax H3 · Turbo", "video", "local",
    modes=list(mm["minimax-h3-turbo"]["modes"].keys()), sizes=SIZES,
    max_seconds=15, fps=24, frame_base=17, frame_rem=5, dim_step=32,
    pricing=GPU_PRICING,
    capabilities={"audio": True, "multiRef": 9, "refVideos": 3, "refAudios": 3,
                  "flf": True, "videoEdit": True, "attribution": "MiniMax H3",
                  "turbo": True, "note": TURBO_NOTE,
                  "styleLoras": H3_LORAS, "maxLoras": H3_MAX_LORAS},
    local_files=mm["minimax-h3-turbo"], sort=9)
# The OFFICIAL 8-step distillation (alibaba-pai, Parallel Decoding
# Distillation) — not an ordinary LoRA: a trunk LoRA plus a per-interval head
# bank its own Apply node loads, emitting the trained sigmas (euler, cfg 1).
# Two things earn it a row beside Turbo: it applies WHOLE on our pruned int8
# checkpoints (zero `ERROR lora` where every other adaln-carrying adapter
# spams 50), and it has a ref2va build — so EPISODE blocks (r2v) run it,
# which the lightx2v row below cannot. A/B'd against Turbo on one block:
# same speed, cleaner frames (no cross-dissolve ghosting); a quoted line's
# tail slurred slightly worse on one take. Distills don't stack (resolve
# refuses pdd beside turbo_lora); style/concept LoRAs stack normally.
row("h3-pdd-local", "minimax-h3", "MiniMax H3 · PDD 8-step", "video", "local",
    modes=list(mm["minimax-h3-pdd"]["modes"].keys()), sizes=SIZES,
    max_seconds=15, fps=24, frame_base=17, frame_rem=5, dim_step=32,
    pricing=GPU_PRICING,
    capabilities={"audio": True, "multiRef": 9, "refVideos": 3, "refAudios": 3,
                  "flf": True, "videoEdit": True, "attribution": "MiniMax H3",
                  "turbo": True,
                  "note": "The official alibaba-pai 8-step distill. Turbo "
                          "speed with cleaner frames side by side (no "
                          "ghosting), and it has a reference-mode build, so "
                          "episodes use it end to end. Sampler and schedule "
                          "are fixed by the distill (euler, 8 steps).",
                  "styleLoras": H3_LORAS, "maxLoras": H3_MAX_LORAS},
    local_files=mm["minimax-h3-pdd"], sort=11)
# A SECOND distillation, from the other team doing this (ModelTC/lightx2v), and
# the interesting difference is not the step count — it is that this one applies
# through a plain LoraLoaderModelOnly, so it depends on no custom node at all
# where the row above dies without the Larryvrh pack. That makes it the safer
# entry on a fresh box; what it is not is measured, unlike the 2.7x above.
row("h3-lightx2v-local", "minimax-h3", "MiniMax H3 · Turbo (lightx2v)",
    "video", "local", modes=list(mm["minimax-h3-lightx2v"]["modes"].keys()),
    sizes=SIZES, max_seconds=15, fps=24, frame_base=17, frame_rem=5,
    dim_step=32, pricing=GPU_PRICING,
    capabilities={"audio": True, "flf": True, "videoEdit": True,
                  "attribution": "MiniMax H3", "turbo": True,
                  "styleLoras": H3_LORAS, "maxLoras": H3_MAX_LORAS,
                  "note": "Step-distilled to 4 (vendor: strength 0.75, sampler "
                          "er_sde). Needs no custom node, unlike the other "
                          "turbo row. fl2va only — no reference mode. The "
                          "vendor notes ComfyUI and Diffusers differ here on "
                          "AUDIO quality, so check the sound before trusting a "
                          "dialogue block to it."},
    local_files=mm["minimax-h3-lightx2v"], sort=12)
row("wan22-local", "wan2.2", "Wan 2.2 14B", "video", "local",
    modes=list(mm["wan2.2"]["modes"].keys()),
    sizes=[s for s in SIZES if s["id"] != "1080p"], max_seconds=8, fps=16,
    pricing=GPU_PRICING, local_files=mm["wan2.2"], sort=30)
row("wan-shinkai-local", "wan2.2", "Wan Shinkai", "video", "local",
    modes=["i2v"], sizes=SIZES[:1], max_seconds=8, fps=16,
    pricing=GPU_PRICING, local_files=mm["wan-shinkai"], sort=31)
# AnimeGen (sort 32) was removed from the picker 2026-10-17. Its model_map
# entry and fetch target stay; re-listing it is this row plus a re-sync.
row("ltx-ttgl-local", "ltx-2.3", "LTX 2.3 · TTGL", "video", "local",
    modes=["i2v"], sizes=[s for s in SIZES if s["id"] != "1080p"], max_seconds=10,
    fps=24, pricing=GPU_PRICING, local_files=mm["ltx-ttgl"], sort=40)
row("ltx-env-local", "ltx-2.3", "LTX 2.3 · Shinkai env", "video", "local",
    modes=["i2v"], sizes=[s for s in SIZES if s["id"] != "1080p"], max_seconds=10,
    fps=24, pricing=GPU_PRICING, local_files=mm["ltx-env"], sort=41)
# LTX 2.5: NATIVE AUDIO like H3 (the only other local family that has it),
# two-pass official pipeline (base at half res -> latent 2x upsample ->
# 4-sigma refine), and an r2v whose references are SLOT-EMBEDDED — four
# subject slots plus a DEDICATED background slot (liconstudio's MSR stack),
# unlike H3's flat nine-picture pool.
#
# VERIFIED LIVE 2026-08-17, 41 frames at 768x448 (8n+1 grid, 24fps): t2v 24s
# and r2v 30s, both returning h264 + AAC 48kHz — i.e. the generated-audio
# branch works on the reference path too, which was the one place this
# deviates from the workflow it was adapted from. The trace confirmed the
# half-res arithmetic (base latent 384x224 upsampling exactly onto 768x448)
# and both distilled schedules (8 steps then 3). The r2v held the location
# from the background slot while composing a NEW camera on it.
row("ltx-25-local", "ltx-2.5", "LTX 2.5 · native audio", "video", "local",
    modes=["t2v", "r2v"], sizes=[s for s in SIZES if s["id"] != "1080p"],
    max_seconds=10, fps=24, pricing=GPU_PRICING,
    capabilities={"audio": True, "multiRef": 4, "backgroundRef": True,
                  "note": "22B distilled int8-convrot, audio generated "
                          "natively. r2v stages up to 4 subject refs plus a "
                          "dedicated background slot (Licon MSR)."},
    local_files=mm["ltx-25"], sort=42)

# --- hosted video -----------------------------------------------------------
#
# WHAT A HOSTED VIDEO ROW HAS TO DECLARE, and why each part is load-bearing.
#
# `modes` is the same vocabulary the local rows use (t2v/i2v/flf/r2v), and it
# is what every picker filters on — `BlockActionModal.MODE_FOR` maps chain->flf
# and extend->i2v, so a row that overstates its modes is a job that dies at the
# provider. A row that UNDERSTATES them is a model the picker never offers.
#
# `local_files` is the "how to call it" fragment (withheld from non-admins by
# `model_catalog_visible`), and for these it carries the ADAPTER plus that
# provider's dialect. Putting the field names here rather than in code is what
# makes the next fal model a catalog insert — the thing `fal_h3.py` set out to
# do and only half managed, because its BODY was fixed even though its endpoint
# was not.
#
# `frame_base` is deliberately ABSENT on every row here: these APIs take
# SECONDS, not frames, so `frameGrid().exact` is false and the duration control
# offers every length and says the pod will round it. Declaring H3's 17n+5 on a
# model that has never heard of it is a number nobody can see is wrong.
#
# ENABLED IS ABOUT THE STUDIO'S KEY, not about whether the adapter works. A
# disabled row still renders for a user who has pasted their own key — the
# picker's `byokRows` forces it back on — so `capabilities.blocked` is what a
# member reads, and it has to say something true and actionable.
_NO_KEY = "the studio has no key for this provider yet — add your own under API keys"

# Seedance takes `duration` as a STRING enum, not a number. A number is a 422
# at submit; the enum is "auto" plus whole seconds.
_SEEDANCE_DUR = ["auto"] + [str(n) for n in range(4, 31)]

H3_CAPS = {"audio": True, "multiRef": 9, "refVideos": 3, "flf": True,
           "attribution": "MiniMax H3", "adapter": "minimax_api"}
row("h3-api-768p", "minimax-h3", "MiniMax H3 API · 768p", "video", "minimax",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=15, fps=24,
    pricing={"unit": "second", "usd": 0.09, "estimate": True,
             "note": "official beta price; some sources list $0.08/s; first 5 image refs free then $0.04 ea"},
    capabilities={**H3_CAPS, "blocked": _NO_KEY},
    local_files={"adapter": "minimax_api", "api_model": "MiniMax-H3"},
    enabled=False, sort=20)
row("h3-api-2k", "minimax-h3", "MiniMax H3 API · 2K", "video", "minimax",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=15, fps=24,
    pricing={"unit": "second", "usd": 0.13,
             "note": "official 2K price; ~$1.95 per 15s master"},
    capabilities={**H3_CAPS, "blocked": _NO_KEY},
    local_files={"adapter": "minimax_api", "api_model": "MiniMax-H3"},
    enabled=False, sort=21)
row("h3-api-regen2k", "minimax-h3", "H3 Regenerate-2K (mastering)", "video", "minimax",
    modes=["v2v"], max_seconds=15, fps=24,
    pricing={"unit": "second", "usd": 0.05, "estimate": True,
             "note": "in-context 2K regeneration of an H3 output; one source lists $0.10/s"},
    capabilities={"attribution": "MiniMax H3", "adapter": "minimax_api",
                  # The one hosted row with no BROWSER adapter, deliberately:
                  # `v2v` is a mode no picker offers and `minimax_api.py` does
                  # not implement, so a spec in `HOSTED_SPECS` would put a row
                  # in front of someone whose only outcome is a failure.
                  "blocked": "video-to-video is not wired on either plane yet"},
    enabled=False, sort=22)
# H3 ON fal IS THREE ENDPOINTS, and the one id this row shipped with was never
# one of them. `fal-ai/minimax/hailuo-3` answers fal's registry with an id-only
# stub, and its schema and model page are 404 — found by
# `scripts/validate_catalog_live.py` (COSTU-40), which reads each endpoint's
# PUBLISHED schema rather than trusting this file. What that schema says:
#   * `image-to-video` declares `end_image_url`, so a CHAIN is expressible here
#     (the row said flf: False);
#   * `reference-to-video` caps EACH list — 9 images, 3 videos, 3 audio clips —
#     so one shared ceiling would send a fourth video into a field that
#     rejects it;
#   * `duration` is an INTEGER 5..15, so a 3s chain is a 422 unless snapped;
#   * `prompt_expansion_mode` defaults to "balanced": fal REWRITES the prompt
#     before rendering. A compiled H3 envelope rewritten by the provider is
#     invariant #6 broken by somebody else, so it is pinned "disabled" on every
#     request (`pin`, sent last so nothing can switch it back on).
#   * `resolution` is 480P/768P/2K/4K; this is the 2K row by name and by price,
#     so it asks for 2K and nothing else.
#   * `aspect_ratio` is PER ENDPOINT, three different ways (checked 2026-09-28):
#     `text-to-video` takes 21:9/16:9/4:3/1:1/3:4/9:16 and NOTHING else (no
#     "auto", default 16:9 — so with no field a portrait t2v rendered
#     landscape); `reference-to-video` takes those six plus "adaptive" (its
#     default); `image-to-video` declares none — the staged frame decides. So
#     t2v always sends the NEAREST of the six (`aspect_fallback: None`: there
#     is no free value to fall back to, and nothing staged to crop), r2v sends
#     the nearest within tolerance and "adaptive" otherwise (MiniMax's own
#     API's rule, `minimax_api.ratio`), and i2v/flf send nothing.
_FAL_H3_NO_REFS = {"images": None, "videos": None, "audios": None}
_FAL_H3 = {
    "endpoints": {"t2v": {"id": "minimax/h3/text-to-video", **_FAL_H3_NO_REFS,
                          "aspect": True, "aspect_fallback": None},
                  "i2v": {"id": "minimax/h3/image-to-video", **_FAL_H3_NO_REFS},
                  "flf": {"id": "minimax/h3/image-to-video", **_FAL_H3_NO_REFS},
                  "r2v": {"id": "minimax/h3/reference-to-video",
                          "aspect": True, "aspect_fallback": "adaptive"}},
    "duration": "int", "durations": [str(n) for n in range(5, 16)],
    "resolutions": ["2K"], "aspect": False,
    "start": "image_url", "end": "end_image_url",
    "images": "reference_image_urls", "videos": "reference_video_urls",
    "audios": "reference_audio_urls",
    "max_images": 9, "max_videos": 3, "max_audios": 3,
    "pin": {"prompt_expansion_mode": "disabled"},
}
row("fal-h3-2k", "minimax-h3", "MiniMax H3 via fal · 2K", "video", "fal",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=15, fps=24,
    # fal PUBLISHES these (read keylessly off each endpoint's model page by
    # scripts/validate_catalog_live.py, which fails when `billing` drifts):
    # $0.05/s at 480p, $0.06 at 768p, $0.13 at 2K, $0.16 at 4K, and on r2v the
    # first 5 reference images free, then $0.08 each. This row asks for 2K only.
    pricing={"unit": "second", "usd": 0.13, "by_resolution": {"2K": 0.13},
             "ref_images": {"free": 5, "usd": 0.08}, "source": "fal model page endpointBilling + pricing text, 2026-09-28",
             "billing": {e: {"unit": "seconds", "price": 0.05} for e in (
                 "minimax/h3/text-to-video", "minimax/h3/image-to-video",
                 "minimax/h3/reference-to-video")},
             "note": "2K; r2v: first 5 reference images free, then $0.08 each"},
    capabilities={**H3_CAPS, "adapter": "fal_video", "flf": True,
                  "refAudios": 3, "blocked": _NO_KEY},
    local_files={"adapter": "fal_video", "fal": _FAL_H3},
    enabled=False, sort=23)

# ---- ByteDance Seedance ----------------------------------------------------
#
# THE MODES ARE THREE SEPARATE ENDPOINTS, and they do not share field names —
# which is the whole reason `fal_video.py` replaced `fal_h3.py`. `image-to-video`
# takes `image_url` AND `end_image_url`, so a CHAIN is expressible; the
# `reference-to-video` one takes `image_urls`/`video_urls`/`audio_urls` and no
# start frame at all. Sending one body to the other endpoint drops every
# reference silently — fal ignores an input the endpoint does not declare — and
# returns a perfectly good clip of the wrong thing.
#
# Checked against the live schemas 2026-09-23 (`validate_catalog_live.py`):
# `text-to-video` declares no reference lists, only `reference-to-video`
# declares a `seed` (a seed sent to the others is DROPPED, so a render the
# studio believes reproducible is not), and every endpoint now serves 1080p —
# the row offered 480p/720p, so a 1080p cut was quietly clamped to 720p.
_SEEDANCE_NO_REFS = {"images": None, "videos": None, "audios": None}
_SEEDANCE_25 = {
    "endpoints": {"t2v": {"id": "bytedance/seedance-2.5/text-to-video",
                          **_SEEDANCE_NO_REFS},
                  # THE i2v ENDPOINT HAS NO REFERENCE LIST. It declares
                  # `image_url` and `end_image_url` and nothing else, so a
                  # model-level `image_urls` written here is dropped by fal and
                  # the extend silently loses the identity sheets staged for
                  # it. Wan 3.0 is the row that can do both at once.
                  # Nor does it take a RATIO: `aspect_ratio` is `const: "auto"`
                  # there (the frame decides), and "16:9" sent into it on every
                  # extend went unflagged until the validator read `const`.
                  "i2v": {"id": "bytedance/seedance-2.5/image-to-video",
                          "images": None, "videos": None, "audios": None,
                          "aspect": False},
                  "flf": {"id": "bytedance/seedance-2.5/image-to-video",
                          "images": None, "videos": None, "audios": None,
                          "aspect": False},
                  "r2v": {"id": "bytedance/seedance-2.5/reference-to-video",
                          "seed": True}},
    "duration": "string", "durations": _SEEDANCE_DUR,
    "resolutions": ["480p", "720p", "1080p"], "aspect": True,
    "audio_flag": "generate_audio", "seed": False,
    "start": "image_url", "end": "end_image_url",
    "images": "image_urls", "videos": "video_urls", "audios": "audio_urls",
    "max_refs": 50,
}
row("seedance-2.5", "seedance", "Seedance 2.5", "video", "fal",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=30, fps=24,
    # fal bills TOKENS — (height x width x (input video + output) seconds x 24)
    # / 1024, at $0.0214/1k (480p, 720p) and $0.0234/1k (1080p) — and publishes
    # the per-second figures below. The flat $0.05 this row carried booked a
    # 720p second at a tenth of its price. REFERENCE-VIDEO seconds are billed
    # too; the ledger does not see those yet (COSTU-29).
    pricing={"unit": "second", "usd": 0.473,
             "by_resolution": {"480p": 0.2205, "720p": 0.473, "1080p": 1.164},
             "source": "fal model page endpointBilling + pricing text, 2026-09-28",
             "billing": {e: {"unit": "1000 tokens", "price": 0.0214} for e in (
                 "bytedance/seedance-2.5/text-to-video",
                 "bytedance/seedance-2.5/image-to-video",
                 "bytedance/seedance-2.5/reference-to-video")},
             "note": "with audio; r2v reference-video seconds are billed on top"},
    capabilities={"audio": True, "multiRef": 50, "refVideos": 50,
                  "refAudios": 50, "flf": True, "adapter": "fal_video",
                  "note": "30s in one pass, up to 50 mixed image/video/audio "
                          "references. The prompt addresses them by position — "
                          "[Image1], [Video1], [Audio1] — so reference ORDER is "
                          "part of the instruction, not a detail.",
                  "blocked": _NO_KEY},
    local_files={"adapter": "fal_video", "fal": _SEEDANCE_25},
    enabled=False, sort=24)
# Seedance 2.0 Fast (fal) was retired 2026-11-22: Seedance 2.5 Flash through
# Atlas is newer, longer and cheaper per second at 480p.

# ---- Alibaba Wan 3.0 -------------------------------------------------------
#
# THE ONLY HOSTED ROW THAT COVERS EVERY MODE THIS STUDIO RENDERS. `first_frame`,
# `last_frame`, `reference_image` (<=10), `reference_video` (<=5) and
# `reference_audio` (<=5) are five `input.media[].type` values on ONE endpoint,
# so an extend, a chain and a reference shot are the same request with a
# different media list. Every other hosted video model here does a subset:
# Seedance has no reference video on its i2v endpoint, FLUX 3 publishes t2v
# only, and Omni Flash cannot end on a given frame at all.
#
# 30 seconds in one pass also means a hosted BLOCK is expressible — H3's own
# ceiling is 14.4s — though nothing queues one yet (see `handle_launch_render`).
_WAN3_CAPS = {"audio": True, "multiRef": 10, "refVideos": 5, "refAudios": 5,
              "flf": True, "adapter": "wan_api",
              "note": "first frame, last frame, and mixed image/video/audio "
                      "references on one endpoint — the only hosted row that "
                      "can do a chain, an extend and a reference shot.",
              "blocked": _NO_KEY}
row("wan3-video", "wan3", "Wan 3.0", "video", "alibaba",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=30, fps=24,
    pricing={"unit": "second", "usd": 0.10,
             "note": "published API pricing: $0.05/s 480P, $0.10/s 720P, "
                     "$0.20/s 1080P — wan_api books the tier it rendered"},
    capabilities=_WAN3_CAPS,
    local_files={"adapter": "wan_api", "api_model": "wan3.0-video"},
    enabled=False, sort=25)
row("wan3-video-prime", "wan3", "Wan 3.0 Prime (fast)", "video", "alibaba",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=30, fps=24,
    pricing={"unit": "second", "usd": 0.10, "estimate": True,
             "note": "the high-speed build; Alibaba does not publish a "
                     "separate rate, so this mirrors the standard one"},
    capabilities=_WAN3_CAPS,
    local_files={"adapter": "wan_api", "api_model": "wan3.0-video-prime"},
    enabled=False, sort=26)

# ---- Black Forest Labs FLUX 3 ---------------------------------------------
#
# t2v ONLY, and that is a documentation fact rather than a model limit. BFL's
# own `/v1/flux-3-video` takes `mode` t2v/i2v/v2v on one endpoint, and the blog
# describes keyframe-to-video (a chain) and video continuation (an extend) —
# but fal publishes the text-to-video schema alone, and the sibling endpoint
# ids are not documented anywhere this could be read from. Declaring i2v on a
# guessed endpoint id is a 404 minutes into a render, so the row claims what is
# confirmed. Add the modes when the ids are.
row("flux-3-video", "flux3", "FLUX 3 Video", "video", "fal",
    modes=["t2v"], max_seconds=20, fps=24,
    pricing={"unit": "second", "usd": 0.17,
             "by_resolution": {"720p": 0.17, "1080p": 0.29}, "source": "fal model page endpointBilling + pricing text, 2026-09-28",
             "billing": {"blackforestlabs/flux-3/text-to-video":
                         {"unit": "seconds", "price": 0.085}},
             "note": "with audio"},
    capabilities={"audio": True, "adapter": "fal_video",
                  "note": "20s with native audio. Only text-to-video is "
                          "documented on fal; BFL's own API adds image-to-video "
                          "and video continuation on one endpoint.",
                  "blocked": _NO_KEY},
    # `duration` is "auto" plus INTEGER seconds 5..20 in fal's published
    # schema (the enum carries no `type`; "auto" is its one string), so a
    # length goes as an int snapped onto that range. It went as a STRING for
    # the row's first life — "7" against an enum holding 7, a 422 unless fal
    # coerces — until the validator's flag was closed (COSTU-40). No seed is
    # declared, so none is sent.
    local_files={"adapter": "fal_video", "fal": {
        "endpoints": {"t2v": "blackforestlabs/flux-3/text-to-video"},
        "duration": "int",
        "durations": ["auto"] + [str(n) for n in range(5, 21)],
        "resolutions": ["720p", "1080p"], "aspect": True,
        "audio_flag": "generate_audio", "seed": False}},
    enabled=False, sort=27)

# Grok Imagine video (xAI, read 2026-12-16). One endpoint for every mode:
# a still is the first frame, reference images select reference-to-video, and
# there is no last-frame field — a chain is not something this row can claim.
# 1.5 takes up to 14 reference images and 3 voice clips. Lite is text or one
# still. The ledger books `usage.cost_in_usd_ticks` (10 billion ticks = $1);
# `usd` is the 720p quote for the picker.
_GROK_VIDEO = {"adapter": "xai_video",
               "note": "480p / 720p / 1080p, 1–15 seconds. No closing-frame pin.",
               "blocked": _NO_KEY}
row("grok-imagine-video-1.5", "grok", "Grok Imagine Video 1.5", "video", "xai",
    modes=["t2v", "i2v", "r2v"], max_seconds=15, fps=24,
    pricing={"unit": "second", "usd": 0.14, "estimate": True,
             "by_resolution": {"480p": 0.08, "720p": 0.14, "1080p": 0.25},
             "note": "$0.08/s 480p, $0.14/s 720p, $0.25/s 1080p, plus $0.01 "
                     "per input image. The response's cost_in_usd_ticks is booked."},
    capabilities={**_GROK_VIDEO, "multiRef": 14, "refAudios": 3},
    local_files={"adapter": "xai_video", "model": "grok-imagine-video-1.5"},
    enabled=False, sort=28)
row("grok-imagine-video-1.5-lite", "grok", "Grok Imagine Video 1.5 Lite", "video", "xai",
    modes=["t2v", "i2v"], max_seconds=15, fps=24,
    pricing={"unit": "second", "usd": 0.03, "estimate": True,
             "by_resolution": {"480p": 0.02, "720p": 0.03, "1080p": 0.14},
             "note": "$0.02/s 480p, $0.03/s 720p, $0.14/s 1080p. Text or one still."},
    capabilities=_GROK_VIDEO,
    local_files={"adapter": "xai_video", "model": "grok-imagine-video-1.5-lite"},
    enabled=False, sort=29)

# Kling's own API (kling.ai, read 2026-12-18). Text-to-video is a prompt;
# image-to-video is keyframes; references (images and videos, not audio clips)
# go to omni-video. Flash publishes 720p and 20 seconds, and its image-to-video
# endpoint takes a first frame only — a closing frame there is a 1201.
# A reference video is billed on top of the output (doubled when it is no
# longer than the result). `usd` is the no-reference quote.
_KLING_CAPS = {"audio": True, "multiRef": 10, "refVideos": 5,
               "adapter": "kling_video", "blocked": _NO_KEY,
               "note": "Official Kling API. References are images and videos; "
                       "a reference video is billed on top of the output."}
_KLING_720 = {"id": "720p", "label": "720p", "dims": {
    "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [720, 720],
    "4:3": [960, 720], "3:4": [720, 960], "21:9": [1680, 720]}}
_KLING_1080 = {"id": "1080p", "label": "1080p", "dims": {
    "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080],
    "4:3": [1440, 1080], "3:4": [1080, 1440], "21:9": [2520, 1080]}}
_KLING_4K = {"id": "4k", "label": "4K", "dims": {
    "16:9": [3840, 2160], "9:16": [2160, 3840], "1:1": [2160, 2160],
    "4:3": [2880, 2160], "3:4": [2160, 2880], "21:9": [5040, 2160]}}
row("kling-4.0", "kling", "Kling 4.0", "video", "kling",
    modes=["t2v", "i2v", "flf", "r2v"], max_seconds=30, fps=24,
    sizes=[_KLING_720, _KLING_1080, _KLING_4K],
    pricing={"unit": "second", "usd": 0.235, "estimate": True,
             "by_resolution": {"720p": 0.157, "1080p": 0.235, "4k": 0.549},
             "note": "no reference video. 720p $0.157/s, 1080p $0.235/s, "
                     "4K $0.549/s. A reference video doubles the billed seconds "
                     "when it is no longer than the result."},
    capabilities={**_KLING_CAPS, "flf": True},
    local_files={"adapter": "kling_video", "model": "kling-4.0"},
    enabled=False, sort=32)
row("kling-4.0-flash", "kling", "Kling 4.0 Flash", "video", "kling",
    modes=["t2v", "i2v", "r2v"], max_seconds=20, fps=24,
    sizes=[_KLING_720],
    pricing={"unit": "second", "usd": 0.094, "estimate": True,
             "by_resolution": {"720p": 0.094},
             "note": "720p only, up to 20s. A reference video is billed on top."},
    capabilities=_KLING_CAPS,
    local_files={"adapter": "kling_video", "model": "kling-4.0-flash"},
    enabled=False, sort=33)

# Gemini Omni Flash (Google direct, never verified live) was retired
# 2026-11-22: Omni 1.2 Flash runs through Atlas (billing/atlas_catalog.json).
# providers/gemini_video.py stays for a user's own Google key.

# --- image models -----------------------------------------------------------
# LoRA entries are OBJECTS, not bare keys: the picker shows several at once with
# per-adapter strength, and it needs a label and a trigger word to say what each
# one does. `key` is the only part that travels in a job payload — the worker
# maps it to a filename through model_map's style_loras, so no .safetensors name
# ever reaches the browser.
LORA = {
    "shinkai": {"key": "shinkai", "label": "Shinkai",
                "hint": "Makoto Shinkai colour, light and cloud rendering."},
    # `strength` is the value the picker STARTS this adapter at. Lenovo is the
    # reason the field exists: its author's range for turbo checkpoints is
    # 1.2-2.0, and every Krea 2 entry here is turbo — seeding it at the shared
    # 1.0 default would have it quietly under-applied on every generation.
    "lenovo": {"key": "lenovo", "label": "UltraReal", "strength": 1.2,
               "hint": "Photographic realism. No trigger word. Author's range: "
                       "0.8 on a raw checkpoint, 1.2-2.0 on turbo (these are turbo)."},
    "identity": {"key": "identity", "label": "Identity Edit",
                 "hint": "Identity-preserving instruction edits (v1.2): restage or "
                         "redress a person while keeping the face. The outfit-variant "
                         "path uses it automatically; strength 1.0, turbo 8-12 steps."},
    "realism": {"key": "realism", "label": "Realism Engine",
                "hint": "v3.1, 1.5GB — broad concept knowledge and photographic "
                        "realism. No trigger word."},
}
K2_LORAS = [LORA["lenovo"], LORA["identity"], LORA["realism"]]
# Krea2EditRebalance conditions on image1..image4 — four is the node's ceiling,
# not ours, so the picker must stop offering slots at four.
K2_CAPS = {"styleLoras": K2_LORAS, "multiRef": 4, "refs": 4,
           "edit": True, "maxLoras": 5, "refNode": "Krea2EditRebalance",
           # The identity-edit path (graphs.krea2_identity_graph): a
           # one-character composition — a storyboard panel, a still — runs
           # the Identity Edit LoRA the way it was trained, with the sheet as
           # in-context latent tokens and an image-grounded encode, instead of
           # the Rebalance conditioning. Automatic where the pack is installed;
           # `payload.identity_edit` forces it either way.
           "identityEdit": True}

im = AWS["image_models"]
for mid, fam, name, files, caps, sort in [
    # The three MiniMax H3 · image rows are 52/53/54 and want to stay
    # contiguous; Klein sits directly under them and has been shifted down
    # once per row added above it — 53 when H3 turbo landed, then 55 when H3
    # PDD took 54. That second shift was overdue: PDD was added AT 54 while
    # Klein was still there, and `catalog.ts` orders on `sort` alone with no
    # tiebreak, so for as long as they collided those two rows came back in
    # whatever order the plan happened to produce. Keep every sort here
    # distinct.
    # Flux.1-dev (+Shinkai) at 55 and plain Flux 2 GGUF at 56 were removed from
    # the picker 2026-09-06. Their model_map entries, graph builders and the
    # `flux`/`flux2` reference fallbacks are untouched — only the catalog rows
    # went — so re-listing one is a tuple here plus a re-sync. NOTE the sync
    # only ever UPSERTS: a row deleted here stays in `model_catalog`, and in
    # every picker, until it is DELETEd from the table as well.
    # Klein's Shinkai LoRA used to be a bare `lora` in model_map, applied to
    # every generation at strength 1.0 with "anime screencap" forced into the
    # prompt — invisible here and impossible to switch off, which mattered
    # because Klein is also the automatic fallback for reference jobs. It is now
    # an ordinary key, so base Klein is reachable and the anime look is opt-in.
    ("klein-local", "flux2", "Flux 2 Klein 9B", im["klein"],
     {"multiRef": 6, "refs": 6, "edit": True, "maxLoras": 3,
      "styleLoras": [
          {"key": "shinkai", "label": "Shinkai", "trigger": "anime screencap",
           "hint": "Anime-screencap look, Klein 9B build. Was forced on every "
                   "Klein render before; now opt-in."}]}, 55),
    # THE 4B IS A SEPARATE ENTRY FROM THE 9B ABOVE, not a rung of it, because
    # the two share neither a checkpoint nor an ENCODER: 9B reads Qwen3-8B
    # fp8mixed and 4B reads Qwen3-4B fp4. It is also the only Black Forest Labs
    # model here under Apache 2.0 rather than a non-commercial licence, which
    # is why `engineCatalog` splits them too.
    #
    # NO `styleLoras`. Klein's own adapter is a 9B build, and a 9B LoRA on a
    # 4B model is the silent partial-apply this file keeps naming — it loads,
    # logs nothing and lands on the wrong widths.
    #
    # `family` is `flux2`, not `klein`: Klein IS Flux 2 architecturally (core
    # detects it as `image_model = "flux2"` off its own state dict), so
    # `flux2_ref_graph` renders it — which is what gives it references, and
    # what makes the DESKTOP able to draw a reference sheet with it through
    # the bundled Python. `max_refs` on the map entry is what actually turns
    # those on (`handlers/images._refs` diverts a family with no `max_refs` to
    # Qwen-Edit); this row's `refs` is only what the picker says.
    #
    # sort 58 rather than 56 — beside the 9B at 55 would mean shifting Anima,
    # and the note above records that shifting these has already collided
    # twice. Distinct beats adjacent.
    ("flux2-klein-4b-local", "flux2", "Flux 2 Klein 4B", im["flux2-klein-4b"],
     {"refs": 4, "multiRef": 4,
      "note": "4 steps, Apache 2.0, ~4GB of weights — the reference model a "
              "laptop can hold"}, 58),
    ("krea2-local", "krea2", "Krea 2 Turbo", im["krea2"], K2_CAPS, 50),
    ]:
    # r2i = "references -> image": the Krea2EditRebalance / Flux2 ReferenceLatent
    # path, a SET of reference images composed into a new frame. Distinct from
    # `edit`, which reworks one supplied image (Flux.1 Kontext). Listing only
    # `edit` meant the multi-reference path had no name anywhere in the UI.
    # `noEdit` means it: plain Flux 2 (removed above) had no reference path of
    # any kind, and listing `edit` for it put a mode in the picker whose
    # references the worker staged and then rendered without — a silent
    # downgrade with no error. No row declares it today; the guard stays,
    # because the next t2i-only finetune would reintroduce exactly that bug.
    modes = ["t2i"]
    if caps.get("refs"):
        modes.append("r2i")
    if caps.get("edit") and not caps.get("noEdit"):
        modes.append("edit")
    row(mid, fam, name, "image", "local", modes=modes,
        pricing=GPU_PRICING, capabilities=caps, local_files=files, sort=sort)
# Qwen-Image-Edit 2509 — the reference model, and the fallback any job with
# references lands on. Three images (TextEncodeQwenImageEditPlus's ceiling), and
# that node is ComfyUI core, so unlike the Krea 2 reference path this one cannot
# be missing its dependency.
# 2511, not 2509 — the map's unet moved and this label did not, so the picker
# named a version it had stopped rendering on.
row("qwen-edit-local", "qwen", "Qwen-Image-Edit 2511", "image", "local",
    modes=["t2i", "r2i", "edit"], pricing=GPU_PRICING,
    capabilities={"refs": 3, "multiRef": 3, "edit": True,
                  "note": "reference-driven editing; strong text rendering"},
    local_files=im["qwen-edit"], sort=49)

# Qwen Image 2.1 (COSTU-44) — t2i, reference COMPOSE and EDIT in one
# checkpoint, TEN references addressed in the prompt as <image1>…, and an
# RGBA-native VAE (transparent output on request). Not a Qwen-Image finetune:
# a new architecture that needs ComfyUI v0.37.0+ (TextEncodeQwenImage21). Its
# licence is the Qwen Research License — NON-COMMERCIAL — which is why the
# note says so on the row and why its weights are never mirrored to our public
# bucket. cfg 1 is the official recipe, so no negative prompt is offered.
row("qwen-image-2.1-local", "qwen21", "Qwen Image 2.1", "image", "local",
    modes=["t2i", "r2i", "edit"], pricing=GPU_PRICING,
    capabilities={"refs": 10, "multiRef": 10, "edit": True, "alpha": True,
                  "maxLoras": 3, "license": "non-commercial",
                  "note": "Generation and editing in one model, up to ten "
                          "references (name them <image1>, <image2>… in the "
                          "prompt), transparent PNG on request. Qwen Research "
                          "License: NON-COMMERCIAL use only. Needs ComfyUI "
                          "0.37+."},
    local_files=im["qwen-image-2.1"], sort=47)

# SenseNova U1.5 — a UNIFIED multimodal model (generation + editing +
# understanding in one 18B checkpoint), not a diffusion model with a text
# encoder bolted on. It matters here for three things nothing else local does
# as well, each measured on this studio's own THE LAST SERVICE beats rather
# than taken from the model card:
#
#   * It OBEYS A WRITTEN CAMERA over a staged plate. The panel case H3 fails —
#     "reposition the camera, shoot a wide, figures small" beside a location
#     master — came back on H3 as the master's own frontal composition and on
#     this as a genuine wide from across the street with the figure small in
#     frame. That is the whole reason storyboard panels keep needing a better
#     model.
#   * It HOLDS A CAST CLOSE. The solo over-the-shoulder that H3 answered with
#     an invented second face — despite the compiled envelope's terminal "no
#     other person … appears" — came back here with one face in frame and the
#     foreground shoulder as an out-of-focus edge, which is exactly what
#     image_prompt.solo_framing asks for.
#   * It RENDERS LEGIBLE TEXT, so a panel whose signage came back as invented
#     lettering can be corrected by an edit instead of a re-plan.
#
# TEN references, the joint-highest here. Its own guide asks for natural
# language naming each image's ROLE plus an explicit keep/change list, which is
# what image_prompt's "prose" shape produces — see SHAPES.
#
# NO styleLoras: the pack exposes a LoRA input and no SenseNova adapter is
# installed, and a picker key with no file behind it is a control that cannot
# reach the render. NO negativePrompt: neither node has a negative input at all
# — guidance is `cfg_scale` plus, on the reference path, `img_cfg_scale`.
row("sensenova-u1-local", "sensenova", "SenseNova U1.5 8B", "image", "local",
    modes=["t2i", "r2i", "edit"], pricing=GPU_PRICING,
    capabilities={"refs": 10, "multiRef": 10, "edit": True,
                  "note": "unified multimodal model — obeys written camera "
                          "direction over a staged plate, holds a closed cast, "
                          "renders legible text; generates natively at ~4MP, "
                          "so a smaller request is snapped up and downscaled"},
    local_files=im["sensenova-u1"], sort=48)


# Hikari Anima — an ANIME illustration model, and a base family of its own
# rather than an SDXL finetune: 4GB bf16 UNET, Qwen3-0.6B-base text encoder,
# the qwen image VAE the Krea 2 set already fetches. Stock ComfyUI loaders.
#
# It is the only local image model here that is NOT distilled: 30 steps at
# cfg 4.0, which means the negative branch is actually evaluated and a real
# negative prompt does something (every Krea 2 entry runs cfg 1.0 and feeds a
# ConditioningZeroOut). t2i only — Anima's ControlNet-LLLite / inpainting stack
# is not installed, so a job with references routes to Qwen-Edit instead of
# rendering a text-to-image over them.
#
# `defaultNegative` is READ OUT OF THE MAP, never retyped: it is what the worker
# actually applies when a job carries no `negative` of its own, and the browser
# cannot see model_map (`local_files` is withheld from non-admins). The
# composer's field shows it as the placeholder so an empty box reads as "this
# string is being applied" rather than "no negative prompt" — two very different
# claims. Copying it by hand would let the two drift apart silently.
row("hikari-anima-local", "anima", "Hikari Anima 1.0", "image", "local",
    modes=["t2i"], pricing=GPU_PRICING,
    capabilities={"noEdit": True, "negativePrompt": True, "maxLoras": 3,
                  "defaultNegative": im["hikari-anima"]["negative"]},
    local_files=im["hikari-anima"], sort=56)

# Anima-2.9B — the same family DEEPENED rather than finetuned: v1's 28
# transformer blocks deep-copied out to 40 (LLaMA-Pro block expansion, zeroed
# output projections, so it starts functionally identical to base), then trained
# on 1.7M anime/illustration samples to a July 2026 knowledge cutoff. Same
# Qwen3-0.6B encoder, same qwen image VAE, same stock loaders — so it is a
# model_map entry and this row, no code.
#
# NO styleLoras, and that absence is deliberate: `gaping` is trained on the
# 28-block v1, whose block indices ALL exist in the 40-block model, so ComfyUI
# would apply it cleanly onto the wrong layers and log nothing. A v1 adapter
# needs its block indices remapped through the author's expand_manifest before
# it can be declared here.
row("anima-29b-local", "anima", "Anima 2.9B", "image", "local",
    modes=["t2i"], pricing=GPU_PRICING,
    capabilities={"noEdit": True, "negativePrompt": True, "maxLoras": 3,
                  "defaultNegative": im["anima-29b"]["negative"],
                  "note": "Anime illustration, danbooru/gelbooru tags plus "
                          "@artist tags and year tags; name a character WITH "
                          "its series or the model confuses it. Knowledge "
                          "cutoff July 2026. Quality/score tags are optional — "
                          "not trained on. THE MORE DETAILED THE PROMPT THE "
                          "BETTER: a short prompt gets a bland empty "
                          "background. 32 steps at cfg 4.0 here; the author's "
                          "band is 28-50 steps at cfg 3.5-5 and calls 50 the "
                          "highest quality. Non-commercial licence."},
    local_files=im["anima-29b"], sort=57)

# MiniMax-H3-Image (2026-11-10) — MiniMax's dedicated image model, replacing the
# three "H3 as an image" rows (h3-image-local / -turbo-local / -pdd-local) that
# took one frame out of the VIDEO model. Those model_map entries stay: the face
# plate derivation in llm.py was MEASURED on h3-image-turbo and is not moved
# off it on faith, and jobs queued before this still resolve.
#
# Native 4MP+ (the builder scales any request up to a 2048x2048 area, 16MP
# ceiling), up to 16 references through the core MiniMaxH3ImageConditioning
# node, and edits that hold everything the prompt does not name — verified on
# the pod 2026-11-22: a 2752x1504 street in 125s cold, and a season change on a
# photo that kept the woman, the sign and the buildings (141s).
#
# LICENCE — MiniMax-H3-Image Community License, and it is stricter than the H3
# video one: offering it as a HOSTED SERVICE to third parties needs MiniMax's
# prior written authorization whatever the revenue (§IV.1), the US/EU/UK/Korea
# are excluded territories, and the UI must say "Powered by MiniMax-H3-Image".
# It shipped admins-only (migration 20261122220000) and was opened to everyone
# on 2026-11-23 (20261123090000): the owner holds the licence.
H3_NATIVE_IMAGE_SIZES = [
    {"id": "4mp", "label": "4MP",
     "dims": {"16:9": [2720, 1536], "9:16": [1536, 2720], "1:1": [2048, 2048]}},
    {"id": "8mp", "label": "8MP",
     "dims": {"16:9": [3840, 2176], "9:16": [2176, 3840], "1:1": [2880, 2880]}},
]
row("minimax-h3-image-local", "minimax-h3-image", "MiniMax-H3-Image", "image", "local",
    modes=["t2i", "r2i", "edit"], pricing=GPU_PRICING, sizes=H3_NATIVE_IMAGE_SIZES,
    capabilities={"refs": 16, "multiRef": 16, "edit": True,
                  "attribution": "Powered by MiniMax-H3-Image",
                  "note": "MiniMax's own image model: native 4MP, up to 16 "
                          "references, and edits that keep whatever you do not "
                          "name. 6 steps, about two minutes cold. Admin-only "
                          "until MiniMax authorises hosted use."},
    local_files=im["minimax-h3-image"], sort=52)

# GPT Image 2.6 (OpenAI, 2026-11) replaces 1.5, 2 and 2.5 Flare, which it
# beats at the same token rates. Sunburst and Flare share OpenAI's price
# ($/1M: text in 5, image in 8, image out 30 — providers/openai_image.py
# books the exact figure from the response's own usage); Flare is the faster
# of the two, which is what the 2.5 panel measurement chose it for.
# `usd` is the quote's flat per-image figure and sits at the high end of a
# medium three-reference panel, so a quote never under-charges.
_GPT26_PRICING = {"unit": "image", "usd": 0.06, "estimate": True,
                  "text_in": 5.0, "image_in": 8.0, "image_out": 30.0,
                  "note": "billed on tokens ($8 in / $30 out per 1M image tokens)"}
row("gpt-image-2.6-sunburst", "openai", "GPT Image 2.6 Sunburst", "image", "openai",
    modes=["t2i", "edit"], pricing=_GPT26_PRICING,
    capabilities={"multiRef": 8, "edit": True,
                  "note": "the higher-fidelity of the two 2.6 variants"},
    local_files={"model": "gpt-image-2.6-sunburst"}, sort=59)
row("gpt-image-2.6-flare", "openai", "GPT Image 2.6 Flare", "image", "openai",
    modes=["t2i", "edit"], pricing=_GPT26_PRICING,
    capabilities={"multiRef": 8, "edit": True,
                  "note": "the faster 2.6 variant; holds a staged cast and follows the written camera"},
    local_files={"model": "gpt-image-2.6-flare"}, sort=60)
# Grok Imagine Image 2.0 (xAI, 2026-12-16). Medium is what a request serves
# when `quality` is left off — and the published request has no quality field,
# so the quote is the medium 1K rate. Edits take up to 5 source images.
# `cost_in_usd_ticks` on the reply is the figure that gets booked.
row("grok-imagine-image-2.0", "grok", "Grok Imagine Image 2.0", "image", "xai",
    modes=["t2i", "edit"],
    pricing={"unit": "image", "usd": 0.06, "estimate": True,
             "note": "medium quality: $0.06 at 1K, $0.07 at 1.5K, $0.08 at 2K, "
                     "plus $0.01 per input image"},
    capabilities={"multiRef": 5, "edit": True, "adapter": "xai_image",
                  "blocked": _NO_KEY,
                  "note": "up to 5 reference images. The response's "
                          "cost_in_usd_ticks is what gets booked."},
    local_files={"adapter": "xai_image", "model": "grok-imagine-image-2.0"},
    enabled=False, sort=61)
# Kling Image 4.0. One endpoint: a still, or the same call with up to 10
# reference images (there is no separate edit path). 2K is the floor.
row("kling-image-4.0", "kling", "Kling Image 4.0", "image", "kling",
    modes=["t2i", "edit"],
    pricing={"unit": "image", "usd": 0.063, "estimate": True,
             "by_resolution": {"2k": 0.063, "4k": 0.094, "8k": 0.157},
             "note": "$0.063 at 2K, $0.094 at 4K, $0.157 at 8K, "
                     "plus $0.003 per reference image"},
    capabilities={"multiRef": 10, "edit": True, "adapter": "kling_image",
                  "blocked": _NO_KEY,
                  "note": "references ride the same call as a still, up to 10"},
    local_files={"adapter": "kling_image", "model": "kling-image-4.0"},
    enabled=False, sort=62)
# ---- Gemini image (Nano Banana) -------------------------------------------
#
# WHY: measured on Rei E3's storyboard, CITY_CAPTURE_2 b5, one variable changed
# — identical compiled panel prompt, identical four reference sheets. Local
# h3-image-turbo returned three characters standing in a row facing camera;
# gpt-image-2 returned the POV over Miko's shoulder the prompt asks for. The
# panel prompt was never the problem, so the lever is the model, and the hosted
# families belong in the picker rather than in a one-off script.
#
# `pricing` carries BOTH shapes on purpose: `unit`/`usd` is what the UI quotes,
# and `image_out`/`text_in` are the $/1M token rates providers/gemini_image.py
# books the exact ledger figure from. They differ 4x across these three, so a
# single default would misprice two of them.
#
# `imageSize` is a per-model ceiling, not a preference: Lite serves 1K only,
# Pro starts at 1K, and asking for a tier a model does not serve is a 400.
# Nano Banana 2 and 2 Lite were retired 2026-11-22: Nano Banana 2.1
# (billing/atlas_image_catalog.json, through Atlas) is newer and costs less
# than 2 at 1K. Pro has no 2.1 successor and stays.
# THE STUDIO'S GOOGLE KEY IS REFUSED by the Gemini API (403 PERMISSION_DENIED
# on countTokens for every image model, measured from the pod 2026-11-22), so
# the Google-direct rows are own-key only: a key of your own turns them on.
# The studio serves Nano Banana through Atlas (billing/atlas_image_catalog.json).
_GOOGLE_KEY_REFUSED = ("the studio's Google key is not authorized for Gemini — "
                       "use the Atlas row, or add your own Google key")
row("nano-banana-pro", "gemini", "Nano Banana Pro", "image", "google",
    modes=["t2i", "edit"],
    pricing={"unit": "image", "usd": 0.134, "estimate": True,
             "text_in": 0.30, "image_out": 120.0,
             "note": "$0.134 at 1K/2K, $0.24 at 4K; batch is half"},
    capabilities={"multiRef": 14, "edit": True, "imageSize": "2K",
                  "note": "up to 5 character refs + 6 object + 3 style",
                  "blocked": _GOOGLE_KEY_REFUSED},
    local_files={"model": "gemini-3-pro-image"}, enabled=False, sort=68)
# Nano Banana 2.1 straight from Google — $0.0336 at 1K, under Atlas's $0.04 —
# for anyone holding their own Google key. The studio reaches the same model
# through Atlas (atlas-nano-banana-2.1).
row("nano-banana-2.1", "gemini", "Nano Banana 2.1", "image", "google",
    modes=["t2i", "edit"],
    pricing={"unit": "image", "usd": 0.0336, "estimate": True,
             "text_in": 1.50, "image_out": 30.0,
             "note": "$0.0336 at 1K, $0.0504 at 2K (Google, 2026-11-22)"},
    capabilities={"multiRef": 14, "edit": True, "imageSize": "2K",
                  "blocked": _GOOGLE_KEY_REFUSED},
    local_files={"model": "gemini-nano-banana-2.1"}, enabled=False, sort=67)
# Seedream 5.0 Pro/Lite on fal were retired 2026-11-22 for Seedream 5.5
# through Atlas (billing/atlas_image_catalog.json). providers/seedream.py and
# falImage.ts stay: a user-added fal endpoint still runs through them.

# --- local music (text -> song, kind 'audio') --------------------------------
# Both are native ComfyUI core, so unlike the Krea 2 reference path there is no
# custom node that can be missing. `modes` is ["t2m"] on every row: neither
# model's cover/repaint/edit modes are exposed by core yet, and listing a mode
# the graph cannot build is how a picker offers something that fails.
#
# The catalog ids are the model_map keys with `-local` appended, deliberately —
# `modelKeyOf` strips exactly that, so none of these needs a MODEL_KEY_EXCEPTIONS
# entry. `h3-local` is the cautionary tale (its short id guesses `h3`, which is
# not a model, and every H3 clip failed the day the worker started reading the
# key). Name a music row to survive the strip and the problem does not arise.
mus = AWS["music_models"]
row("minimax-music3-local", "minimax-music3", "MiniMax Music 3", "audio", "local",
    modes=["t2m"], pricing=GPU_PRICING, max_seconds=360,
    local_files=mus["minimax-music3"],
    capabilities={
        "lyrics": True, "instrumental": True, "sectionTags": True,
        "sampleRate": 44100, "attribution": "MiniMax Music 3",
        "promptStyle": "caption",
        "note": "Full songs to 5 minutes with sung vocals. The caption wants "
                "three parts — global metadata (genre, BPM, key, emotional arc), "
                "vocal details (gender, timbre, delivery) and arrangement. "
                "Lyrics take [Intro]/[Verse]/[Chorus]/[Bridge]/[Outro] section "
                "tags. Duration is a CEILING: the model plans its own length "
                "and often finishes early."},
    sort=40)
# 8 steps at cfg 1 against Music 3's 30 at 1.7 — measured 32s vs 91s for the
# same 20 seconds of audio, both warm-ish. It is the one to reach for when you
# want five candidates, not one.
ACE_NOTE = ("Tag-driven rather than prose: comma-separated genre/instrument/mood "
            "tags, with BPM, key, time signature and language as separate typed "
            "controls the encoder actually conditions on. Distilled to 8 steps. "
            "`generate_audio_codes` runs the 5Hz planner LM — on gives better "
            "song structure, off is faster and widens genre variety.")
row("acestep-1.5-local", "acestep", "ACE-Step 1.5 · Turbo", "audio", "local",
    modes=["t2m"], pricing=GPU_PRICING, max_seconds=300,
    local_files=mus["acestep-1.5"],
    capabilities={
        "lyrics": True, "instrumental": True, "sectionTags": True,
        "musicalMeta": True, "sampleRate": 48000, "turbo": True,
        "promptStyle": "tags", "note": ACE_NOTE},
    sort=41)
# XL is a 10GB DiT on the 4B planner instead of a 4.8GB one on the 1.7B, and
# both files are fetched ON FIRST USE (resolve.music_model -> fetchmodel). That
# is the same contract every video row has, but it is ~18GB here, so the row
# says so rather than leaving someone watching a job sit at 0%.
XL_FETCH = "First render on this row downloads ~18GB (XL DiT + the 4B planner)."
row("acestep-1.5-xl-local", "acestep", "ACE-Step 1.5 XL · Turbo", "audio", "local",
    modes=["t2m"], pricing=GPU_PRICING, max_seconds=300,
    local_files=mus["acestep-1.5-xl"],
    capabilities={
        "lyrics": True, "instrumental": True, "sectionTags": True,
        "musicalMeta": True, "sampleRate": 48000, "turbo": True,
        "promptStyle": "tags",
        "note": f"{ACE_NOTE} XL on the 4B planner, which follows a long prompt "
                f"more closely than the 1.7B. {XL_FETCH}"},
    sort=42)
# The un-distilled twin: 50 steps at cfg 7 rather than 8 at 1. Same files as the
# XL turbo row plus its own 10GB checkpoint.
row("acestep-1.5-xl-sft-local", "acestep", "ACE-Step 1.5 XL · SFT", "audio", "local",
    modes=["t2m"], pricing=GPU_PRICING, max_seconds=300,
    local_files=mus["acestep-1.5-xl-sft"],
    capabilities={
        "lyrics": True, "instrumental": True, "sectionTags": True,
        "musicalMeta": True, "sampleRate": 48000,
        "promptStyle": "tags",
        "note": f"{ACE_NOTE.replace('Distilled to 8 steps. ', '')} "
                f"Not distilled — 50 steps at cfg 7, so it is roughly 6x the "
                f"render of the turbo rows and the one to try when a turbo take "
                f"sounds thin. First render downloads ~28GB."},
    sort=43)

# YuE2 renders from a SCORE (two-voice ABC). With a score supplied it plays it
# as written; with only a prompt the model plans one first (YuE2GenerateABC),
# so a composer request works too. It was desktop-only from 2026-09-24 (CC BY-NC
# weights) and has been licensed for the studio cloud since 2026-10-20. Its
# 3.8GB checkpoint is fetched on first use (fetch_models.sh yue2). The bf16
# entry is reachable by model_key (the Director's generate_music) and has no
# picker row: int8 is the standard choice and the sort ladder has no gap.
YUE2_NOTE = ("Sheet music to a recorded track: it plans a two-voice score from "
             "your style prompt and lyrics, then performs it, so a theme can be "
             "checked and revised note for note across an episode. Lyrics take "
             "[verse]/[chorus] section tags. Length follows the score.")
row("yue2-3b-local", "yue2", "YuE2 3B", "audio", "local",
    modes=["t2m"], pricing=GPU_PRICING, max_seconds=360,
    local_files=mus["yue2-3b"],
    capabilities={
        "lyrics": True, "instrumental": True, "sectionTags": True,
        "sampleRate": 48000, "score": True, "promptStyle": "caption",
        "note": f"{YUE2_NOTE} First render downloads ~4GB."},
    sort=44)

# --- local SFX (text -> sound, kind 'audio', mode 't2sfx') -------------------
# `kind` stays 'audio' — `model_catalog.kind`'s check constraint allows exactly
# ('video','image','audio','llm','embed','post'), and inventing a 'sfx' value
# would need a migration AND would make every existing audio surface blind to
# these rows. The MODE is what separates them: `t2m` is a song, `t2sfx` is a
# sound, and `sfxModels()` / `musicModels()` filter on that.
sfx = AWS["sfx_models"]
SA3_NOTE = ("One sentence of sound design, not tags: name the source, the "
            "material and the action, then the space it happens in ('heavy "
            "steel hatch dragging open, pneumatic hiss, long concrete "
            "reverb'). End with the length in seconds — the model was trained "
            "on captions that state it. Stereo out.")
row("stable-audio-3-medium-local", "stable-audio-3", "Stable Audio 3 Medium", "audio",
    "local", modes=["t2sfx"], pricing=GPU_PRICING, max_seconds=380,
    local_files=sfx["stable-audio-3-medium"],
    capabilities={
        "promptStyle": "prose", "turbo": True, "stereo": True,
        "categories": ["sfx", "one-shot", "instrument", "music"],
        "note": f"{SA3_NOTE} Distilled to 8 steps at cfg 1, so a 3-second hit "
                f"is a few seconds of GPU. No negative prompt: at cfg 1 the "
                f"negative branch cannot contribute — use the BASE row for "
                f"that. First render downloads ~10GB."},
    sort=45)
# The un-distilled twin. Same size again on disk, and the ONLY row here where a
# negative prompt does anything — same rule as Anima on the image side.
row("stable-audio-3-medium-base-local", "stable-audio-3", "Stable Audio 3 Medium · Base",
    "audio", "local", modes=["t2sfx"], pricing=GPU_PRICING, max_seconds=380,
    local_files=sfx["stable-audio-3-medium-base"],
    capabilities={
        "promptStyle": "prose", "stereo": True, "negativePrompt": True,
        "categories": ["sfx", "one-shot", "instrument", "music"],
        "note": f"{SA3_NOTE} Not distilled — 50 steps at cfg 7, so it is "
                f"roughly 6x the render of the turbo row, and the only SFX row "
                f"whose negative prompt is live. First render downloads ~10GB."},
    sort=46)
# 2.3GB against 9.2GB, and trained on effects specifically. Worth reaching for
# when the queue is long or the sound is a short one-shot.
row("stable-audio-3-small-sfx-local", "stable-audio-3", "Stable Audio 3 Small · SFX",
    "audio", "local", modes=["t2sfx"], pricing=GPU_PRICING, max_seconds=120,
    local_files=sfx["stable-audio-3-small-sfx"],
    capabilities={
        "promptStyle": "prose", "turbo": True, "stereo": True,
        "categories": ["sfx", "one-shot"],
        "note": f"{SA3_NOTE} The small effects-specialist checkpoint — 2.3GB "
                f"against Medium's 9.2GB, capped at 2 minutes. First render "
                f"downloads ~3.5GB."},
    sort=47)

# --- video -> audio (kind 'audio', mode 'v2a') ------------------------------
# A FIFTH generation family and the first whose INPUT is a video. `modes` is
# what separates it from the SFX rows above — `catalog.sfxModels()` filters on
# `t2sfx` and this one declares `v2a`, so an MMAudio row cannot turn up in the
# picker built for "describe me a sound" and render eight seconds of something
# that needed a clip it was never given. Same discriminator rule the Stable
# Audio rows already follow to stay out of the MUSIC picker.
v2a = AWS["v2a_models"]
row("mmaudio-large-44k-v2-local", "mmaudio", "MMAudio · Large 44k v2", "audio",
    "local", modes=["v2a"], pricing=GPU_PRICING,
    # int(), because `model_catalog.max_seconds` is an INTEGER column and
    # this value is a float in model_map (30.0, beside trained_seconds
    # 8.0 — both are durations and floats are right for the worker, which
    # clamps against them). PostgREST rejects "30.0" for an integer with
    # 22P02 and the whole sync 400s on ONE row, so every model in the
    # catalog silently stops updating until someone reads the body of
    # that error. Measured: the catalog had not synced since this row was
    # added.
    max_seconds=int(v2a["mmaudio-large-44k-v2"]["max_seconds"]),
    local_files=v2a["mmaudio-large-44k-v2"],
    capabilities={
        "promptStyle": "prose", "stereo": False, "video2audio": True,
        # DERIVED from model_map, never hand-written — the `defaultNegative`
        # rule. `local_files` carries the same numbers and is withheld from
        # non-admins by `model_catalog_visible`, so a picker that read it
        # would show the recipe to some accounts and a guess to the rest.
        "steps": v2a["mmaudio-large-44k-v2"]["steps"],
        "cfg": v2a["mmaudio-large-44k-v2"]["cfg"],
        # cfg 4.5 is a real classifier-free scale, so the negative branch is
        # evaluated — unlike every distilled audio row in this catalog, where
        # offering the field would be offering a control that provably cannot
        # change the render.
        "negativePrompt": bool(v2a["mmaudio-large-44k-v2"].get("negative")),
        "trainedSeconds": v2a["mmaudio-large-44k-v2"]["trained_seconds"],
        "syncFps": v2a["mmaudio-large-44k-v2"]["sync_fps"],
        "note": "Scores a SILENT CLIP: it watches the frames and writes a "
                "synchronised soundtrack, so footsteps land on the footfall. "
                "The prompt names the sources you want ('boots on wet gravel, "
                "distant traffic'); the negative keeps things out ('music, "
                "speech'). Trained on 8-second videos — 5-12s is the band "
                "where sync holds. First render downloads ~5.1GB plus a "
                "500MB vocoder.",
    },
    sort=48)

# --- speech (text -> voice, kind 'audio', mode 'tts') ------------------------
# The fourth audio mode. These are the providers `handle_tts` can actually
# reach, which is the whole point of listing them: the panel this replaced
# offered Fish Speech v2, Cartesia Sonic, Kokoro and ElevenLabs Turbo v2.5 in a
# picker the worker never read, so every one of them rendered as OpenAI's
# `alloy`. A row here means `payload.provider` resolves to a real code path.
#
# `provider` is the vendor column; the MODE (`tts`) is what separates these
# from music (`t2m`) and sound effects (`t2sfx`) inside `kind: "audio"`.
row("openai-tts", "openai-tts", "OpenAI · gpt-4o-mini-tts", "audio", "openai",
    modes=["tts"],
    pricing={"unit": "mtok", "usd": 0.60, "estimate": True,
             "note": "billed per character of input"},
    capabilities={
        "voices": ["alloy", "echo", "fable", "onyx", "nova", "shimmer"],
        "delivery": "instructions",
        "note": "Six stock voices, no cloning. Delivery is passed as a plain "
                "instruction ('whispered, urgent'), so it takes prose rather "
                "than tags. The dependable default for narration."},
    sort=52)
row("elevenlabs-v3", "elevenlabs", "ElevenLabs v3 · tags", "audio", "elevenlabs",
    modes=["tts"],
    pricing={"unit": "mtok", "usd": 30.0, "estimate": True,
             "note": "billed per character; v3 is the expressive tier"},
    capabilities={
        "castVoices": True, "delivery": "tags", "cloning": "hosted",
        "note": "The voices the pipeline casts characters into, so a line "
                "auditioned here is the take the episode will get. Delivery "
                "compiles to a v3 audio tag ([whispers], [angry]). It clones "
                "too, and this is the only engine whose clone can be CAST onto "
                "a character — what it returns is an ordinary voice id, so the "
                "whole episode's dialogue can speak in it."},
    sort=51)
# Eleven v4 (2026-09-28) for the studio's voice panel: the row carries the model
# name in `capabilities.elModel` (local_files is withheld from members) and the
# panel sends it as `payload.el_model`. The episode pipeline stays on v3 because
# its delivery compiles to v3's bracket tags, and ElevenLabs' model page lists
# audio tags for v4 Turbo but not for v4 — so v4 takes no delivery control here
# rather than risk reading a tag aloud.
row("elevenlabs-v4", "elevenlabs", "ElevenLabs v4", "audio", "elevenlabs",
    modes=["tts"],
    pricing={"unit": "mtok", "usd": 100.0, "estimate": True,
             "note": "billed per character; the most natural ElevenLabs model"},
    capabilities={
        "castVoices": True, "delivery": "none", "cloning": "hosted",
        "elModel": "eleven_v4",
        "note": "ElevenLabs' newest model: the most natural read of a line, "
                "with high-fidelity cloned voices. Speaks the cast's own "
                "ElevenLabs voices. No inline delivery tags — use v3 for "
                "[whispers]-style direction."},
    sort=50)
# Cloning. Two rows because the two mean different things by it — one registers
# a voice with a service, the other is zero-shot from the clip every time.
row("fish-s2", "fish", "Fish Audio · S2 (hosted)", "audio", "fish",
    modes=["tts"],
    pricing={"unit": "mtok", "usd": 15.0, "estimate": True,
             "note": "billed per character by Fish Audio"},
    capabilities={
        "cloning": "hosted", "delivery": "none",
        "note": "Speaks as a cloned voice. The reference clip is registered "
                "with Fish once and every later line cites the id it returns, "
                "so cloning here is a one-time upload. Needs a Fish Audio key "
                "(add your own under API keys). No territory or non-commercial "
                "restriction."},
    sort=54)
# Disabled until it has rendered a line on the box: the weights are 11GB, the
# inference tree is a separate venv with its own pinned torch, and offering a
# row that cannot render is exactly the silent failure the rest of this file
# exists to prevent. Flip `enabled` after the engine window's model list s2-pro and one
# successful job.
row("fish-s2-local", "fish", "Fish Speech S2-Pro (local)", "audio", "local",
    modes=["tts"], pricing=GPU_PRICING,
    capabilities={
        "cloning": "zero-shot", "delivery": "tags", "local": True,
        "note": "Zero-shot cloning — no registration, the reference "
                "clip IS the voice and is read at every line. Free per use and "
                "private. LICENCE: Fish Audio Research (NON-COMMERCIAL); the "
                "hosted row has no such restriction. 11GB of weights plus its "
                "own venv."},
    enabled=False, sort=55)
# Voxtral 4B TTS. Disabled for the same reason fish-s2-local is: nothing has
# spoken a line through it yet, and it has no endpoint until VOXTRAL_BASE_URL
# names one (Mistral hosted, or a vLLM-Omni serve — which is a THIRD serving
# stack with its own torch pin, so it gets its own venv the way s2-pro does,
# never the ComfyUI one).
#
# `delivery: "none"` is the fact to read before reaching for it to cure a
# robotic read: ElevenLabs v3 takes inline performance tags and this does not.
# Its expression is the VOICE PRESET (casual/cheerful/neutral x gender), so a
# writer's per-line `delivery` prose has nowhere to go.
row("voxtral-4b-tts", "voxtral", "Voxtral 4B TTS", "audio", "voxtral",
    modes=["tts"],
    pricing={"unit": "mtok", "usd": 0, "estimate": True,
             "note": "free on a local vLLM-Omni serve; billed per character "
                     "on Mistral's hosted endpoint"},
    capabilities={
        "cloning": "none", "delivery": "none",
        "voices": list(("neutral_female", "neutral_male", "casual_female",
                        "casual_male", "cheerful_female")),
        "note": "20 preset voices as fixed voice EMBEDDINGS (5 English, plus "
                "a male/female pair per supported language) — expression is "
                "the preset, and there are no inline performance tags, so a "
                "line's delivery note cannot reach it. 24kHz. Needs "
                "VOXTRAL_BASE_URL. LICENCE: CC-BY-NC (NON-COMMERCIAL) — the "
                "weights and the reference voices both."},
    enabled=False, sort=58)

# Breeze TTS 2 — the pod's own voice engine, and since 2026-09-01 the default
# the PIPELINE casts dialogue with (`DIALOGUE_PROVIDER`). Three modes the
# studio uses: DESIGN a voice from prose (how every character gets one —
# `dialogue_synth.cast_breeze_voice`), CLONE from a clip + its transcript
# (every line, from the designed clip), DIRECT a clone from an instruction
# (the writer's `delivery`). Vocal events in the text — (laugh), (sigh),
# (cough), (clears throat) — are performed, not read. 24 kHz mono. Ranked #1
# open-weight on the Artificial Analysis TTS leaderboard at release.
row("breeze-tts-2", "breeze", "Breeze TTS 2 (local)", "audio", "local",
    modes=["tts"], pricing=GPU_PRICING,
    capabilities={
        "castVoices": True, "cloning": "zero-shot", "delivery": "instruction",
        "local": True, "vocalEvents": ["laugh", "sigh", "cough", "clears throat"],
        "note": "The voices the pipeline now designs characters into, from "
                "the writer's own description — so a line auditioned here is "
                "the take the episode gets. Delivery is an open-language "
                "instruction ('speak slowly, restrained'), not a tag, and "
                "'(sigh)' in the text is performed. Zero-shot cloning from any "
                "clip (the transcript is read off it if you don't type one). "
                "Runs in the studio cloud or on this machine; free per use. LICENCE: BreezeBlue Research "
                "(NON-COMMERCIAL) — the weights and their outputs."},
    sort=56)
# The SECOND local voice engine, the same shape as Breeze — designs a voice
# from prose, clones every line from the designed clip — and **Apache 2.0**
# where Breeze's weights are non-commercial, which is the whole reason it is
# here. `enabled=False` until it has spoken a line on the box: the
# `fish-s2-local` precedent, and this repo's rule for a local row.
#
# WHAT IT CANNOT DO IS IN THE NOTE because the absence is otherwise silent:
# `generate_voice_clone` takes no `instruct`, so a cast line cannot be steered
# by a delivery note the way Breeze's can, and `(sigh)` is stripped rather
# than performed — there is no documented event vocabulary and the word would
# be read aloud. `worker/qwen_voice.py` declares both as capabilities so the
# pipeline never asks.
row("qwen3-tts", "qwen3-tts", "Qwen3-TTS 1.7B (local)", "audio", "local",
    modes=["tts"], pricing=GPU_PRICING, enabled=True,
    capabilities={
        "castVoices": True, "cloning": "zero-shot", "delivery": "none",
        "local": True, "vocalEvents": [],
        "note": "Designs a character's voice from the writer's description and "
                "clones every line from that clip, exactly as Breeze does — and "
                "APACHE 2.0, weights and outputs, where Breeze's are "
                "non-commercial. Two checkpoints (~9GB): VoiceDesign designs, "
                "Base clones, and neither can do the other's job. It cannot "
                "steer a line's delivery (no instruction input on the clone) "
                "and does not perform '(sigh)', so a delivery note reaches the "
                "read through punctuation alone. About 9s to design a voice "
                "and 4s a line on a large GPU, 24kHz mono, and a cloned line "
                "stays close to its designed voice. Runs in the studio cloud "
                "or on this machine; free per use."},
    sort=57)
# Fish Audio Drama 3 (2026-11-21) on the pod: a 35B mixture-of-experts TTS
# (3B active) served by SGLang-Omni (worker/drama_tts.py, unit drama-tts). It
# CLONES — zero-shot from a clip and its transcript — and speaks a cast
# member's existing Breeze/Qwen voice, with point tags ([sighs], [laughs])
# placed where the event lands. It cannot design a voice from a description,
# so it never casts a plan: `voice_engines.can_design`.
#
# LICENCE: Fish Audio Research Licence (research / non-commercial unless Fish
# Audio grants a commercial licence). Offered to all members on the owner's
# decision, 2026-11-22, with "Built with Fish Audio" on the row.
row("fish-drama-3", "fish-drama", "Fish Audio Drama 3", "audio", "local",
    modes=["tts"], pricing=GPU_PRICING, enabled=True,
    capabilities={
        "castVoices": True, "cloning": "zero-shot", "delivery": "tags",
        "cloneOnly": True, "local": True,
        "vocalEvents": ["laugh", "sigh", "cough", "clears throat"],
        "attribution": "Built with Fish Audio",
        "note": "Fish Audio's scene-and-dialogue voice model. Speaks a cloned "
                "voice, or a cast member's existing voice, with [sighs] and "
                "[laughs] performed where you put them. It cannot invent a "
                "voice from a description — clone one first. LICENCE: Fish "
                "Audio Research Licence (non-commercial unless licensed by "
                "Fish Audio). Built with Fish Audio."},
    sort=53)

# --- LLM / embeddings (director backends) -----------------------------------
row("claude-api", "claude", "Claude (API key)", "llm", "anthropic",
    pricing={"unit": "mtok", "usd": 5.0,
             "note": "claude-opus-5: $5/MTok in · $25/MTok out"},
    capabilities={"streaming": True, "tools": True}, sort=71)
row("ollama-local", "qwen3", "Ollama (on this machine)", "llm", "ollama",
    pricing={"note": "runs on this machine"},
    capabilities={"local": True, "tools": True}, sort=72)
row("openai-compat", "custom", "OpenAI-compatible endpoint", "llm", "openai",
    pricing={"note": "depends on endpoint (default gpt-4o-mini $0.15/$0.60 per MTok)"},
    capabilities={"streaming": True}, sort=73)
row("text-embedding-3-small", "openai", "text-embedding-3-small", "embed", "openai",
    pricing={"unit": "mtok", "usd": 0.02, "estimate": True}, sort=80)

# --- post-processing --------------------------------------------------------
row("seedvr2-3b", "seedvr2", "SeedVR2 3B fp8 (restore/upscale)", "post", "local",
    modes=["upscale"], pricing=GPU_PRICING,
    capabilities={"batchRule": "4n+1", "temporal": True}, sort=90)
row("rife47", "rife", "RIFE 4.7 (interpolate)", "post", "local",
    modes=["interpolate"], pricing=GPU_PRICING, sort=91)
row("facedetailer", "impact", "FaceDetailer (hero shots)", "post", "local",
    modes=["facefix"], pricing=GPU_PRICING,
    capabilities={"perFrame": True, "flickerRisk": True}, sort=92)
row("vrgdg-grain-color", "vrgdg", "Film grain + color match (de-AI)", "post", "local",
    modes=["grain", "colormatch", "sharpen"], pricing=GPU_PRICING, sort=93)
# Open-H3-Regenerate-2K-IC (NVIDIA SANA): the post chain's `h3_regen` pass —
# the clip as H3's reference video, an in-context LoRA writing it at 1080P /
# 2K / 4K. MiniMax H3 Community Licence (the H3 video model's own terms).
row("open-h3-regen-2k", "minimax-h3", "Open-H3-Regenerate-2K (regenerate at 2K/4K)",
    "post", "local", modes=["h3_regen"], pricing=GPU_PRICING,
    capabilities={"attribution": "Powered by MiniMax H3", "windowFrames": 124,
                  "resolutions": ["1080p", "2k", "4k"]}, sort=94)

ALL_KEYS = ["id", "family", "display_name", "kind", "provider", "modes", "sizes",
            "max_seconds", "fps", "frame_base", "frame_rem", "dim_step", "pricing",
            "capabilities", "local_files", "enabled", "sort"]

# The browser turns a catalog id into a model_map key to put on payload.model_key,
# and it does that by GUESSING: strip "-local", with a hand-kept exception table
# for the ids where that guess is wrong (src/lib/projectSettings.ts modelKeyOf).
# Nothing enforced the two agreeing, and nothing had to while handle_clip_gen
# ignored model_key entirely — the day it started honouring it, "h3-local" became
# "h3", which is not a model, and every H3 clip failed with
# `model 'h3' not available`.
#
# This is the enforcement. Every local row is checked against the model_map entry
# it was actually built from (found by identity, so it cannot drift), and a
# mismatch aborts the generator instead of shipping a catalogue the frontend
# will mistranslate. Keep MODEL_KEY_EXCEPTIONS identical in both files.
MODEL_KEY_EXCEPTIONS = {
    "h3-local": "minimax-h3",
    "h3-turbo-local": "minimax-h3-turbo",
    "h3-pdd-local": "minimax-h3-pdd",
    "h3-lightx2v-local": "minimax-h3-lightx2v",
    "wan22-local": "wan2.2",
    # Desktop-only (model_map.desktop.json): a quantised rung has no row of
    # its own here, so `check_model_keys` never sees these — the picker offers
    # them as VARIANTS of the family row instead.
    "h3-q5-local": "minimax-h3-q5",
    "h3-q4-local": "minimax-h3-q4",
    "h3-q3-local": "minimax-h3-q3",
}


def model_key_of(catalog_id):
    """Mirror of modelKeyOf() in src/lib/projectSettings.ts."""
    if catalog_id in MODEL_KEY_EXCEPTIONS:
        return MODEL_KEY_EXCEPTIONS[catalog_id]
    return catalog_id[: -len("-local")] if catalog_id.endswith("-local") else catalog_id


def check_model_keys(rows):
    """Return [(catalog_id, guessed_key, real_key)] for rows that mistranslate."""
    by_id = {id(v): k for k, v in AWS["models"].items()}
    by_id.update({id(v): k for k, v in AWS["image_models"].items()})
    by_id.update({id(v): k for k, v in AWS.get("music_models", {}).items()})
    by_id.update({id(v): k for k, v in AWS.get("sfx_models", {}).items()})
    by_id.update({id(v): k for k, v in AWS.get("v2a_models", {}).items()})
    bad = []
    for r in rows:
        lf = r.get("local_files")
        real = by_id.get(id(lf)) if lf is not None else None
        if real is None:          # hosted row, or a fragment built inline
            continue
        guess = model_key_of(r["id"])
        if guess != real:
            bad.append((r["id"], guess, real))
    return bad

def check_lora_keys(rows):
    """Return [(catalog_id, key)] for LoRA picks the model_map cannot resolve.

    Same class of bug as check_model_keys, one layer down: the picker offers a
    key, the payload carries it, and the worker drops it with a log line nobody
    reads — the adapter simply never applies. Silent, and indistinguishable from
    "that LoRA doesn't do much". Both sides are generated from this file and the
    map, so they can be held to agree here.
    """
    bad = []
    for r in rows:
        lf = r.get("local_files")
        if not lf:
            continue
        declared = set((lf.get("style_loras") or {}))
        for lora in (r.get("capabilities") or {}).get("styleLoras") or []:
            key = lora["key"] if isinstance(lora, dict) else lora
            if key not in declared:
                bad.append((r["id"], key))
    return bad


def check_sorts(rows):
    """Return [(kind, sort, [ids])] for rows of one kind that share a `sort`.

    Third of the same class as check_model_keys and check_lora_keys: a
    disagreement this file can be held to, whose symptom is silence.
    `catalog.ts` reads the catalog with `.order("sort")` and no tiebreak, so
    two rows of one kind carrying the same number come back in whatever order
    the query plan produced — both render, both work, and only their ORDER is
    arbitrary, which is why it survives review and then moves under you on a
    re-sync, a reindex or a Postgres upgrade.

    It has happened three times here, each time because a row was ADDED AT a
    number another row already held: H3 image PDD onto Klein's 54, H3 video PDD
    onto base H3's 10, and lightx2v onto another video row's 11.

    Grouped by KIND ALONE, deliberately, and not by tier. A picker groups by
    `tierOf`, which is decided in the BROWSER — `byokRows` marks a row the user
    holds a key for, `desktopRows` marks a bundled one, and neither mark is
    stored in this table — so which group a row lands in is not knowable from
    here. At rest every row is the studio's `cloud` tier, so a pod row and a
    hosted row of one kind DO compete (they did: Anima 2.9B and GPT Image 2
    both sat on 59). Unique within the kind is the superset that stays correct
    whatever those marks do at read time.
    """
    by_kind = {}
    for r in rows:
        by_kind.setdefault(r["kind"], {}).setdefault(r["sort"], []).append(r["id"])
    return [(kind, sort, sorted(ids))
            for kind in sorted(by_kind)
            for sort, ids in sorted(by_kind[kind].items())
            if len(ids) > 1]

def no_studio_keys(rows):
    """Hosted image and video rows as THIS build can offer them.

    The rows above are written for a studio that holds provider keys of its
    own: a row is `enabled` where the studio has a key, and its `blocked` text
    says what the studio is missing. This build has no studio and no keys but
    the ones in the user's own keychain, so every hosted image or video row
    starts disabled and `byokRows` turns it on the moment that provider's key
    is stored. Left as written, GPT Image read as ready on a machine with no
    OpenAI key, and Nano Banana told the reader about a key and a row that do
    not exist here.

    A `blocked` reason that is about the model rather than about the studio
    (a mode nothing implements yet) is kept. Speech and chat rows are not
    touched: the Audio & Voice studio and the backend picker mark those from
    the keychain themselves.
    """
    for r in rows:
        if r["kind"] not in ("image", "video") or r["provider"] in ("local", "ollama"):
            continue
        r["enabled"] = False
        caps = r.get("capabilities") or {}
        if "studio" in str(caps.get("blocked", "")).lower():
            caps = {k: v for k, v in caps.items() if k != "blocked"}
            r["capabilities"] = caps
    return rows


def emit(rows):
    """The rows as a TypeScript module.

    JSON with a type annotation rather than a `.json` import: `resolveJsonModule`
    would type every field as its literal, so `kind` would be `"video"` instead
    of the union and every consumer would need a cast.
    """
    body = json.dumps(
        [{k: r.get(k) for k in ALL_KEYS} for r in rows], indent=2, ensure_ascii=False)
    return (
        "// GENERATED by scripts/gen_model_catalog.py — do not edit.\n"
        "//\n"
        "// Every model this build can offer, derived from infra/model_map.full.json\n"
        "// (local rows) plus the hand-written hosted rows in the generator. Read it\n"
        "// through src/lib/catalog.ts, never directly: that module is what the\n"
        "// pickers, the frame grids and the studio plane all go through.\n"
        "//\n"
        "// Re-generate after ANY change to the model map or to the generator:\n"
        "//   python3 scripts/gen_model_catalog.py\n"
        "import type { ModelCatalogRow } from \"./db/types\";\n\n"
        f"const CATALOG: ModelCatalogRow[] = {body};\n\n"
        "export default CATALOG;\n")


if __name__ == "__main__":
    mistranslated = check_model_keys(rows)
    if mistranslated:
        print("refusing to generate — these catalog ids do not map to their "
              "model_map key, so the browser would send an unresolvable "
              "payload.model_key:", file=sys.stderr)
        for cid, guess, real in mistranslated:
            print(f"  {cid}: modelKeyOf gives '{guess}', model_map has '{real}'",
                  file=sys.stderr)
        print("  fix: add the pair to MODEL_KEY_EXCEPTIONS here AND in "
              "src/lib/projectSettings.ts", file=sys.stderr)
        sys.exit(1)
    unresolvable = check_lora_keys(rows)
    if unresolvable:
        print("refusing to generate — these rows offer LoRA keys their model_map "
              "entry does not declare, so the worker would drop them silently:",
              file=sys.stderr)
        for cid, key in unresolvable:
            print(f"  {cid}: '{key}' missing from that entry's style_loras",
                  file=sys.stderr)
        sys.exit(1)
    collisions = check_sorts(rows)
    if collisions:
        print("refusing to generate — these rows share a `sort` within one kind, "
              "so the picker would list them in an order nothing decides:",
              file=sys.stderr)
        for kind, sort, ids in collisions:
            print(f"  {kind} sort={sort}: {', '.join(ids)}", file=sys.stderr)
        print("  fix: give each row its own number — take the next free one, or "
              "take the slot and shift everything below it down", file=sys.stderr)
        sys.exit(1)

    text = emit(no_studio_keys(rows))
    if "--check" in sys.argv:
        try:
            current = open(OUT).read()
        except FileNotFoundError:
            current = ""
        if current != text:
            print(f"{OUT} is stale — run: python3 scripts/gen_model_catalog.py",
                  file=sys.stderr)
            sys.exit(1)
        print(f"{OUT} is up to date ({len(rows)} rows)")
        sys.exit(0)
    with open(OUT, "w") as f:
        f.write(text)
    kinds = {}
    for r in rows:
        kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
    print(f"wrote {OUT}: {len(rows)} rows "
          + ", ".join(f"{n} {k}" for k, n in sorted(kinds.items())))
