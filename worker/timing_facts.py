"""timing_facts.py — what a render WAS, recorded for the ETA history.

`job_timings` exists to answer "how long will this take", and for its whole
life it could not: no `master_pass` row ever carried a width, a frame count or
a step count (0 of 1,057 on 2026-09-25), because the capture read them off the
PAYLOAD and a master pass's payload names a block, not a size. So every ETA in
the app fell back to a constant — "~45m" for a three-block episode and for a
thirty-block one alike.

The facts are read off the GRAPH instead, at `comfy.submit`, which is the one
place every ComfyUI-driving handler passes through with what it actually
resolved: the latent builder's width/height/length after the model's own snap,
the scheduler's step count after turbo/PDD rewrote it, how many pictures,
videos and sound files were staged, how many adapters were spliced in. That is
also why this needed no change to any handler — a fact stamped by hand in
twenty handlers is a fact forgotten in the twenty-first.

Three hooks, all small, and all no-ops outside a collecting job:
  - `worker.run_job` opens a collection (`begin`) and hands `finish()` to
    `sb.record_timing`;
  - `comfy.submit` calls `observe_graph`;
  - `comfy.wait` calls `observe_tick` with the sampler's `(n, total)`.

The collection is THREAD-LOCAL because the cpu/api/llm pool runs jobs
concurrently with the gpu lane on the main thread, and a module global would
file one job's graph under another's timing. Handlers submit from the thread
that runs them, so the thread is the job.

NOTHING HERE MAY RAISE INTO A RENDER. Telemetry that fails a paid render is a
straight downgrade; every public function swallows its own errors.

PRIVACY: `job_timings` is readable by every signed-in account (it is shared
ETA telemetry), so only COUNTS are recorded — how many adapters, never which.
A hash of a set drawn from a dozen catalogue keys is enumerable, so it is not
a substitute.
"""
import threading
import time

#: Latent builders that carry a video's width/height/length. Pinned against
#: `resolve.LATENT_CLASSES` by a test — resolve writes the size into exactly
#: these, so a builder added there and not here is a render recorded sizeless.
VIDEO_LATENTS = frozenset({
    "Wan22ImageToVideoLatent", "WanImageToVideo", "WanFirstLastFrameToVideo",
    "EmptyHunyuanLatentVideo", "EmptyHunyuanVideo15Latent", "EmptyLTXVLatentVideo",
    "HunyuanVideo15ImageToVideo", "LTXVImgToVideo",
    "MiniMaxH3ImageToVideo", "MiniMaxH3ReferenceToVideo", "EmptyMiniMaxH3LatentAV",
})
#: Latent builders for stills. `batch_size` is read as the frame count so a
#: batch of four is four pictures' worth of work, not one.
IMAGE_LATENTS = frozenset({
    "EmptyLatentImage", "EmptySD3LatentImage", "EmptyFlux2LatentImage",
    "EmptyHiDreamO1LatentImage",
})
#: Nodes that run a sampling loop. Their COUNT is the number of passes (a
#: refine or split pass samples twice in one graph).
SAMPLERS = frozenset({
    "KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced", "SamplerCustom",
    "MMAudioSampler",
})
LORA_LOADERS = frozenset({
    "LoraLoaderModelOnly", "LoraLoader", "LoraLoaderBypassModelOnly",
    "MiniMaxH3TurboLoRA",
})
#: A latent upsampler doubles the picture after the first pass, so the latent
#: builder's own size is HALF the delivered one (LTX 2.5's `latent_scale`).
#: Recorded at the delivered size, because that is what the browser asks the
#: estimator about.
LATENT_X2 = frozenset({"LTXVLatentUpsampler"})
IMAGE_LOADERS = frozenset({"LoadImage"})
VIDEO_LOADERS = frozenset({"VHS_LoadVideo", "VHS_LoadVideoPath", "LoadVideo"})
AUDIO_LOADERS = frozenset({"LoadAudio", "VHS_LoadAudio", "VHS_LoadAudioUpload"})

_I2V = {"WanImageToVideo", "LTXVImgToVideo", "HunyuanVideo15ImageToVideo"}


def _num(v):
    """An input's literal as a number, or None for a link / placeholder."""
    if isinstance(v, bool) or isinstance(v, (list, dict)):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _linked(v):
    """ComfyUI API links are `[node_id, slot]`."""
    return isinstance(v, list) and len(v) == 2


def _sigma_count(s):
    """ManualSigmas carries its schedule as a comma list; N sigmas is N-1 steps."""
    if not isinstance(s, str):
        return None
    n = sum(1 for p in s.replace(";", ",").split(",") if p.strip())
    return n - 1 if n > 1 else None


def graph_facts(graph):
    """Size facts of ONE submitted API graph. Pure; never raises on a shape it
    does not recognise — an unknown graph is simply a sizeless one."""
    out = {"width": None, "height": None, "frames": None, "steps": None,
           "passes": 0, "loras": 0, "images_in": 0, "videos_in": 0,
           "audio_in": 0, "mode": None, "refine": False, "split_pass": False}
    if not isinstance(graph, dict):
        return out
    upscale2 = False
    area = 0.0
    for node in graph.values():
        if not isinstance(node, dict):
            continue
        ct = node.get("class_type") or ""
        ins = node.get("inputs") or {}
        if ct in VIDEO_LATENTS or ct in IMAGE_LATENTS:
            w, h = _num(ins.get("width")), _num(ins.get("height"))
            n = _num(ins.get("length"))
            if n is None and ct in IMAGE_LATENTS:
                n = _num(ins.get("batch_size")) or 1.0
            # The largest builder is the render; a graph that also builds a
            # small preview or a reference latent must not shrink the record.
            if w and h and w * h * (n or 1) > area:
                area = w * h * (n or 1)
                out["width"], out["height"] = int(w), int(h)
                out["frames"] = int(n) if n else 1
            if out["mode"] is None:
                out["mode"] = _mode_of(ct, ins)
        if ct in SAMPLERS:
            out["passes"] += 1
        if ct in ("KSampler", "KSamplerAdvanced", "BasicScheduler", "MMAudioSampler"):
            s = _num(ins.get("steps"))
            if s and (out["steps"] is None or s > out["steps"]):
                out["steps"] = int(s)
        if ct == "ManualSigmas":
            s = _sigma_count(ins.get("sigmas"))
            if s and (out["steps"] is None or s > out["steps"]):
                out["steps"] = s
        if ct == "MiniMaxH3PDDAccApply":
            # PDD emits its own trained sigmas; `nfe` is the step count and the
            # BasicScheduler beside it is no longer the schedule.
            s = _num(ins.get("nfe"))
            if s:
                out["steps"] = int(s)
        if ct in LORA_LOADERS:
            out["loras"] += 1
        if ct in LATENT_X2:
            upscale2 = True
        if ct in IMAGE_LOADERS:
            out["images_in"] += 1
        elif ct in VIDEO_LOADERS:
            out["videos_in"] += 1
        elif ct in AUDIO_LOADERS:
            out["audio_in"] += 1
        if ct == "NeonH3RefineLatent":
            out["refine"] = True
        if ct == "SplitSigmasDenoise":
            out["split_pass"] = True
        if ct == "ComfyUILTX25MSRMultiReferenceGuide":
            out["mode"] = "r2v"
    if upscale2 and out["width"]:
        out["width"], out["height"] = out["width"] * 2, out["height"] * 2
    return out


def _mode_of(ct, ins):
    if ct == "MiniMaxH3ReferenceToVideo":
        return "r2v"
    if ct == "MiniMaxH3ImageToVideo":
        if _linked(ins.get("last_frame")):
            return "flf"
        return "i2v" if _linked(ins.get("first_frame")) else "t2v"
    if ct == "WanFirstLastFrameToVideo":
        return "flf"
    if ct in _I2V:
        return "i2v"
    if ct == "Wan22ImageToVideoLatent":
        return "i2v" if _linked(ins.get("start_image")) else "t2v"
    if ct in IMAGE_LATENTS:
        return "t2i"
    if ct in VIDEO_LATENTS:
        return "t2v"
    return None


def merge(acc, g):
    """Fold one graph's facts into a job's running total. A job may submit
    several graphs — a post chain window by window, a sheet's anchor then its
    take — so the WORK is summed (`mp_frames`) while the headline size is the
    largest single graph's, which is what the legacy columns can hold."""
    acc["submits"] = acc.get("submits", 0) + 1
    w, h, n = g.get("width"), g.get("height"), g.get("frames")
    if w and h:
        mpf = (w * h / 1e6) * (n or 1)
        acc["mp_frames"] = round(acc.get("mp_frames", 0.0) + mpf, 4)
        if mpf >= acc.get("_largest", 0.0):
            acc["_largest"] = mpf
            acc["width"], acc["height"], acc["frames"] = w, h, n
            if g.get("steps"):
                acc["steps"] = g["steps"]
            if g.get("mode"):
                acc["mode"] = g["mode"]
    elif g.get("steps") and not acc.get("steps"):
        acc["steps"] = g["steps"]
    for k in ("passes", "loras", "images_in", "videos_in", "audio_in"):
        acc[k] = max(acc.get(k, 0), g.get(k) or 0)
    for k in ("refine", "split_pass"):
        acc[k] = bool(acc.get(k) or g.get(k))
    if not acc.get("mode") and g.get("mode"):
        acc["mode"] = g["mode"]
    return acc


# --------------------------------------------------------- the collector ----
_local = threading.local()

#: Seconds between the last sampler step and the job finishing (VAE decode,
#: mux, B2 upload, registry writes) when this process has not measured any.
TAIL_DEFAULT_S = 25
_TAIL_KEEP = 25
_tails = {}          # kind -> recent measured tails, newest last
_tails_lock = threading.Lock()


def begin(job=None):
    """Open a collection for the job this thread is about to run."""
    try:
        job = job or {}
        p = job.get("payload") or {}
        mode = p.get("mode") or job.get("mode")
        _local.acc = {}
        _local.kind = job.get("kind")
        _local.mode = mode if isinstance(mode, str) else None
        _local.t0 = time.time()
        _local.first_tick = None   # wall time of the first sampler tick
        _local.phase = None        # the sampler phase being watched, see observe_tick
        _local.active = 0.0        # seconds spent inside closed sampler phases
    except Exception:  # noqa: BLE001 — telemetry never fails a job
        pass


def collecting():
    return getattr(_local, "acc", None) is not None


def observe_graph(graph):
    """comfy.submit hook: fold the graph about to run into this job's facts."""
    try:
        if collecting():
            merge(_local.acc, graph_facts(graph))
    except Exception:  # noqa: BLE001
        pass


def _close_phase():
    ph = _local.phase
    if ph is not None:
        _local.active += max(0.0, ph["t_adv"] - ph["t0"])
    _local.phase = None


def observe_tick(prog, now=None):
    """comfy.wait hook. `prog` is `(n, total)` from ComfyUI's newest tqdm line.

    Two things the log does that a naive reading gets wrong:
      - the newest line at submit time can still be the PREVIOUS prompt's
        finished `20/20`, so a finished bar never opens a phase;
      - a finished bar goes on being the newest line through the decode that
        follows it, so a phase's active time ends at the tick where `n` last
        ADVANCED, not at the last tick seen — otherwise the VAE decode would be
        billed as sampling.
    A total that changes, or an `n` that goes backwards, is a new phase: a
    split pass's stage 2, a refine pass, the next post-chain window."""
    try:
        if not collecting() or not prog:
            return
        n, total = int(prog[0]), int(prog[1])
        t = time.time() if now is None else now
        ph = _local.phase
        if ph is not None and (total != ph["total"] or n < ph["n_adv"]):
            _close_phase()
            ph = None
        if ph is None:
            if n >= total:
                return
            if _local.first_tick is None:
                _local.first_tick = t
            _local.phase = {"total": total, "t0": t, "n0": n, "t_adv": t, "n_adv": n}
            return
        if n > ph["n_adv"]:
            ph["t_adv"], ph["n_adv"] = t, n
    except Exception:  # noqa: BLE001
        pass


def tail_for(kind):
    """Median measured tail for a job kind in THIS process, or the default."""
    with _tails_lock:
        xs = sorted(_tails.get(kind) or [])
    if not xs:
        return TAIL_DEFAULT_S
    return xs[len(xs) // 2]


def remaining_seconds(prog, now=None):
    """Seconds left in the CURRENT sampler phase plus the measured tail after
    it, or None until two ticks of this phase have been seen. It says nothing
    about phases it has not reached: a confident number built on a guess is
    worse than no number, and the queue shows no estimate rather than a wrong
    one."""
    try:
        if not collecting() or not prog or _local.phase is None:
            return None
        n, total = int(prog[0]), int(prog[1])
        ph = _local.phase
        if ph["total"] != total or n <= ph["n0"] or n >= total:
            return None
        t = time.time() if now is None else now
        per_step = (t - ph["t0"]) / (n - ph["n0"])
        return max(1, int(round(per_step * (total - n) + tail_for(_local.kind))))
    except Exception:  # noqa: BLE001
        return None


def finish(now=None):
    """Close the collection and return the job's facts ({} when nothing was
    collected). `load_seconds` is claim to first sampler tick — staging, model
    load, text encode — and `active_seconds` the time inside sampler phases.
    A job that never sampled (ffmpeg only, a hosted call) records neither, so
    the estimator can tell "no sampler" from "instant sampler"."""
    try:
        if not collecting():
            return {}
        acc = dict(_local.acc)
        acc.pop("_largest", None)
        t = time.time() if now is None else now
        _close_phase()
        if _local.first_tick is not None:
            load = round(_local.first_tick - _local.t0, 2)
            active = round(_local.active, 2)
            acc["load_seconds"], acc["active_seconds"] = load, active
            tail = (t - _local.t0) - load - active
            if tail > 0 and _local.kind:
                with _tails_lock:
                    xs = _tails.setdefault(_local.kind, [])
                    xs.append(round(tail, 1))
                    del xs[:-_TAIL_KEEP]
        if _local.mode:
            # The job's own mode outranks a graph guess: an H3 still renders
            # through the image-to-video builder and would otherwise read i2v.
            acc["mode"] = _local.mode
        return acc
    except Exception:  # noqa: BLE001
        return {}
    finally:
        _local.acc = None
        _local.phase = None
