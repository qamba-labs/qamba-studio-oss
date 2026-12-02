"""Which finishing passes a clip gets in the FINAL render.

Python twin of src/lib/postChain.ts — same op ids, same order, same rule for
what `clips.post = null` means. Pure: no imports, no I/O, so it is testable off
the pod. The implementations live in handlers/post.py; the orchestration in
handlers/render.py.

Two things worth keeping straight:

`null` is INHERIT, not "no passes". The browser writes null when a clip follows
the project's chain and an object (`{}` included) when it overrides it, so a
project-wide "everything gets grain" reaches every clip that never asked for
something different, and a clip that genuinely wants nothing can still say so.

The chain is split around the clip's own normalize step, because it is the same
split the mastering canon already implies. `source` passes (SeedVR2 restore,
RIFE, FaceDetailer) run BEFORE ops/fit — an upscaler wants the original pixels,
and its output is then fitted back to the timeline's frame, which is what makes
it a restore rather than a bigger picture. `finish` passes (grade, grain) run
AFTER, on the normalized frame, because grain applied at source resolution and
then rescaled is mush, and an upscaler handed grain sharpens the noise.

BEFORE THE OPS, NOT BEFORE THE CUT. A source pass sees the clip's [in, out]
window at the take's own geometry, never the whole downloaded take: the take's
length is unbounded where the clip's is bounded by the edit, so running these
on the file meant a 3s clip of a 12s take paid four times over and the peak was
set by something no edit could bring down. It is what made a real render OOM —
see handlers/render.source_window, and handlers/post.POST_CHUNK_PIXELS for the
bound that catches the clips which are genuinely that long.
"""

#: THE FACES GO FIRST, right after LMS and before the restore, the refine and
#: the frame-rate pass. They sat after all three until 2026-09-25, and each of
#: those put the face pass in a worse position than the take itself:
#:   * after SeedVR2, H3 re-samples the face crop from a high starting sigma
#:     (0.889 on the default schedule), which re-decides exactly the fine
#:     detail the restore had just added — a soft face on a sharpened frame;
#:   * after interpolation, H3 (a 24 fps model) is handed a 48 fps crop run
#:     whose audio covers only half its latent's clock, so the lip-sync
#:     reference is wrong by construction;
#:   * after an enlarge, the tracker crops and samples a bigger frame for no
#:     gain, since the stitch resamples back into it anyway.
#: This is LMS's own argument (below), applied to the face passes: a pass that
#: re-decides pixels belongs at the size and rate the model was trained at.
#: The reference studio in research/maestro2/finishing.md §3.1 orders its face
#: refiner before interpolation and restoration for the same reasons.
#: UNMEASURED here as an A/B — the order is a correctness argument, and the
#: op list's order is part of the clip cache key, so every clip whose chain
#: holds a face pass beside a restore, refine or interpolate re-renders once.
POST_ORDER = ["lms", "facefix", "h3_facefix", "h3_regen", "upscale", "ltx_refine",
              "interpolate", "color_match", "grain"]

#: Passes that may not run together, with the reason a caller can print.
#: The two face passes are alternatives, not a stack: one inpaints every
#: frame through an image model and the other re-generates the tracked crop
#: through H3, so running both re-decides the same pixels twice — the same
#: shape `resolve()` refuses `refine` + `split_pass` for, and for the same
#: reason (it is three passes and untested, not a stack anyone measured).
EXCLUSIVE = [
    (("facefix", "h3_facefix"),
     "the two face passes rewrite the same faces — pick one"),
    # Both re-render the whole picture generatively at full denoise, from two
    # different models; stacked, the refine re-decides every detail LMS added.
    # Untested as a stack — refused like the two face passes until measured.
    (("lms", "ltx_refine"),
     "LMS and the LTX refine both re-render the whole picture — pick one"),
    # Regenerate 2K re-renders the whole clip at the delivery size; an upscale,
    # a refine or LMS after (or before) it re-decides the same pixels.
    (("h3_regen", "upscale"),
     "Regenerate 2K already enlarges the clip — pick it or the upscale"),
    (("h3_regen", "ltx_refine"),
     "Regenerate 2K and the LTX refine both re-render the whole picture — pick one"),
    (("h3_regen", "lms"),
     "Regenerate 2K and LMS both re-render the whole picture — pick one"),
]

#: op id -> which side of the clip's normalize step it runs on
POST_STAGE = {
    # LMS FIRST: it is a detail pass at the take's own size (ref2va re-render
    # under keyframe guides) — run after the restore it would be asked to
    # re-decide pixels SeedVR2 just enlarged, at a size it was not trained at.
    "lms": "source",
    "upscale": "source",
    "ltx_refine": "source",
    "interpolate": "source",
    "facefix": "source",
    "h3_facefix": "source",
    "h3_regen": "source",
    "color_match": "finish",
    "grain": "finish",
}

#: Ops that drive ComfyUI. These decide the render's LANE — worker.py fills the
#: cpu/api/llm pool concurrently with the serial gpu slot, so a cpu-lane render
#: that loads SeedVR2 puts a second model beside a live generation.
#:
#: `color_match` is in here even though colour transfer is arithmetic and loads
#: no model: it runs on KJNodes' ColorMatch, so it occupies the ComfyUI queue,
#: which is the serial resource this set exists to protect. Membership is
#: "drives ComfyUI", not "uses the GPU". Only `grain` is genuinely ffmpeg-only.
#: `h3_regen` is the one exception the other way: it runs NVIDIA's own
#: pipeline outside ComfyUI, but it frees ComfyUI's models and fills the card,
#: so it needs the serial gpu lane for the same reason.
GPU_OPS = {"lms", "upscale", "ltx_refine", "interpolate", "facefix",
           "h3_facefix", "h3_regen", "color_match"}

#: The passes that restore or refine the picture BEFORE it is fitted to the
#: frame — the ones whose detail survives only if the frame they are fitted to
#: is the one the cut delivers. When any clip runs one and the delivery is
#: larger than the timeline, the render uses the delivery size as its canvas
#: (handlers/render.handle_tl_render), so the flattened master is never
#: resampled upward. Twin of RESTORE_OPS in src/lib/postChain.ts.
RESTORE_OPS = {"upscale", "ltx_refine", "h3_regen"}

_IDS = set(POST_ORDER)


def normalize(v):
    """Row value -> chain dict, or None for "inherit".

    Strict rather than forgiving: a jsonb column takes anything, and a chain of
    ``{"grian": true}`` that silently reads as empty is a switch that looks on
    and renders off.
    """
    if v is None or not isinstance(v, dict):
        return None
    return {k: True for k, on in v.items() if k in _IDS and on is True}


def resolve(clip_post, project_chain):
    """-> (mode, chain), mode being "inherit" or "custom"."""
    own = normalize(clip_post)
    if own is None:
        return "inherit", (normalize(project_chain) or {})
    return "custom", own


def active_ops(chain, stage=None):
    """The ops that will run, in the order they run. `stage` filters to one
    side of the normalize step."""
    if not chain:
        return []
    return [op for op in POST_ORDER
            if chain.get(op) is True and (stage is None or POST_STAGE[op] == stage)]


def chain_conflict(chain):
    """-> the reason two active ops cannot run together, or None.

    Checked BEFORE a render rather than in an applier: by the time a pass runs
    the clip's GPU time is already spent, and a chain that quietly dropped one
    of the pair would be the silent downgrade every gate in this file exists
    to prevent.
    """
    ops = set(active_ops(chain))
    for pair, why in EXCLUSIVE:
        if ops.issuperset(pair):
            return why
    return None


def needs_gpu(chain):
    return any(op in GPU_OPS for op in active_ops(chain))


def describe(chain):
    ops = active_ops(chain)
    return " + ".join(ops) if ops else "none"
