"""memory_budget.py — will this render fit, asked BEFORE it is submitted.

Twin of `src/lib/memoryBudget.ts`, pinned by a golden fixture both test
suites read (`src/lib/__fixtures__/memory_budget_cases.json`): the pod asks
this file, the desktop asks the TypeScript, and two answers to "does a
719-frame pass fit" would be two different studios.

WHAT IS MODELLED. A video DiT's peak is its resident weights plus activations
that grow with the sequence it attends over — frames x pixels, plus what the
staged references add to that sequence. ComfyUI can stream weights out of the
card when activations need the room (slower, and it needs system RAM for what
it streams), but activations cannot be streamed. So four verdicts:

  ok      everything resident with headroom;
  tight   it fits, near the ceiling — a co-resident model (a voice engine, the
          reviewer's judge) or allocator fragmentation can push it over;
  stream  weights must stream from system RAM — it runs, slower;
  over    the activations alone (plus the smallest weight slice ComfyUI keeps
          on the card) exceed it, or the RAM to stream into is not there.

CALIBRATED ON THIS STUDIO'S OWN MEASUREMENTS, not borrowed. Another engine's
constants (fitted to an in-process offloader on 24GB cards) do not transfer to
ComfyUI, which Qamba measured as non-monotonic at low VRAM. H3 on the pod
(96GB, RTX PRO 6000, int8 convrot, cu128):
  - resident: 32,429MB transformer + 20,725MB of text encoder ComfyUI does not
    free after encoding + ~5.5GB of VAEs = 58.6GB before a single step;
  - a 294-frame 1280x736 edit with a half-width reference video (346.2M
    pixel-frames) peaked at 82,236MB allocated and OOM'd once, then fitted on a
    retry — the "tight" boundary, and the slope: (82.2-58.6)/346.2 = 0.068GB
    per million pixel-frames;
  - a 311-frame PDD r2v block with seven pictures died beside a 9GB voice
    engine at 82,880MB — "fits alone, not with company" is what tight means;
  - a 702-frame 1280x704 pass peaks ~97GB and streams weights to system RAM.
The thresholds below reproduce all three. Every other family is ESTIMATED from
H3's slope scaled by its latent compression and width, and says so: an
estimate may warn, it may never refuse (`measured`).
"""
import json
import os
import subprocess

#: Fractions of the card: at or under OK_FRAC everything is resident with
#: headroom; at or under STREAM_FRAC a streamed render still has headroom.
OK_FRAC = 0.80
STREAM_FRAC = 0.85

#: GB of activation per million pixel-frames of the effective sequence;
#: pixel-frames one staged PICTURE adds to it (H3 conditions each picture as
#: one latent frame, which is four pixel frames at its 4x temporal
#: compression); and the linear scale a reference VIDEO is loaded at
#: (`resolve.REF_VIDEO_SCALE`, half width, a quarter of the pixels).
PROFILES = {
    "h3": {"act": 0.068, "image_frames": 4, "ref_video_scale": 0.5, "measured": True},
    # 32x32x8 latents (8x fewer tokens per pixel-frame than H3's 16x16x4) over a
    # comparable width, and a second pass at full size: an estimate.
    "ltx": {"act": 0.012, "image_frames": 1, "ref_video_scale": 1.0, "measured": False},
    # Wan 2.2 5B: H3's 16x16x4 latents at ~0.57x the width.
    "wan5b": {"act": 0.039, "image_frames": 1, "ref_video_scale": 1.0, "measured": False},
    # Wan 2.2 14B / 2.1: 8x8x4 latents (4x H3's tokens per pixel-frame) at ~0.95x.
    "wan14b": {"act": 0.26, "image_frames": 1, "ref_video_scale": 1.0, "measured": False},
    "wan1b": {"act": 0.078, "image_frames": 1, "ref_video_scale": 1.0, "measured": False},
}

#: H3 on the pod: what is resident before the first step, and the smallest
#: slice of weights ComfyUI keeps on the card while streaming the rest.
POD_H3_WEIGHTS_GB = 58.6
POD_H3_SLICE_GB = 6.0
#: The pod's system RAM, for what a streamed render has to hold.
POD_RAM_GB = float(os.environ.get("POD_RAM_GB") or 62)


def profile_for(model):
    """The memory profile for a model key or catalog id, or None."""
    m = (model or "").lower()
    if "h3" in m or "minimax" in m:
        return "h3"
    if m.startswith("ltx"):
        return "ltx"
    if "wan" in m:
        if "5b" in m:
            return "wan5b"
        return "wan1b" if "1.3b" in m or "1b" in m else "wan14b"
    return None


def pixel_frames_m(profile, width, height, frames, images=0, ref_video_frames=()):
    """The effective sequence in MILLIONS of pixel-frames."""
    p = PROFILES[profile]
    px = width * height / 1e6
    seq = px * (frames + images * p["image_frames"])
    s = p["ref_video_scale"]
    for rf in ref_video_frames or ():
        seq += px * s * s * rf
    return seq


def footprint(profile, width, height, frames, *, weights_gb, slice_gb,
              images=0, ref_video_frames=(), ram_need_gb=None):
    """Peak VRAM, resident and streamed, in GB. Pure."""
    mpxf = pixel_frames_m(profile, width, height, frames, images, ref_video_frames)
    act = PROFILES[profile]["act"] * mpxf
    return {
        "mpxf": round(mpxf, 3),
        "activation_gb": round(act, 2),
        "resident_gb": round(weights_gb + act, 2),
        "stream_gb": round(slice_gb + act, 2),
        "ram_need_gb": ram_need_gb,
        "measured": PROFILES[profile]["measured"],
    }


def judge(fp, vram_gb, ram_gb=None):
    """The verdict for a footprint on a card of `vram_gb` (and `ram_gb` of
    system RAM to stream into, when known). Pure."""
    card = max(0.1, float(vram_gb))
    resident, stream = fp["resident_gb"], fp["stream_gb"]
    ram_short = (ram_gb is not None and fp.get("ram_need_gb") is not None
                 and fp["ram_need_gb"] > ram_gb)
    if resident <= OK_FRAC * card:
        v = "ok"
    elif resident <= card:
        v = "tight"
    elif stream <= STREAM_FRAC * card and not ram_short:
        v = "stream"
    elif stream <= card and not ram_short:
        v = "tight"
    else:
        v = "over"
    # AN ESTIMATE DOES NOT GET TO SAY "over": that verdict is earned by a
    # measurement (the rule engineCatalog.fitNote states for downloads).
    if v == "over" and not fp.get("measured"):
        v = "tight"
    need = resident if v in ("ok", "tight") and resident <= card else stream
    return {"verdict": v, "need_gb": round(need, 1), "card_gb": round(card, 1),
            "ram_short": bool(ram_short)}


def legal_frames(base, rem, lo, hi):
    """Frame counts on a model's grid (base*n + rem), largest first."""
    top = hi - ((hi - rem) % base)
    return list(range(top, lo - 1, -base))


def max_frames(profile, width, height, *, weights_gb, slice_gb, vram_gb,
               ram_gb=None, images=0, grid=(17, 5), lo=5, hi=719,
               accept=("ok", "stream"), ram_need_gb=None):
    """The longest legal frame count that lands in `accept` on this card, or
    None when not even the shortest does."""
    base, rem = grid
    for f in legal_frames(base, rem, lo, hi):
        fp = footprint(profile, width, height, f, weights_gb=weights_gb,
                       slice_gb=slice_gb, images=images, ram_need_gb=ram_need_gb)
        if judge(fp, vram_gb, ram_gb)["verdict"] in accept:
            return f
    return None


# ----------------------------------------------------------------- the pod ----
_card = [None]


def pod_card_gb():
    """This box's graphics memory, from nvidia-smi once; `POD_VRAM_GB` (96, the
    pod's card) when that cannot be asked."""
    if _card[0] is None:
        gb = None
        try:
            r = subprocess.run(["nvidia-smi", "--query-gpu=memory.total",
                                "--format=csv,noheader,nounits"],
                               capture_output=True, text=True, timeout=5)
            gb = float(r.stdout.strip().splitlines()[0]) / 1024
        except Exception:  # noqa: BLE001 — no nvidia-smi is not an error here
            pass
        _card[0] = gb or float(os.environ.get("POD_VRAM_GB") or 96)
    return _card[0]


def pod_check(model, width, height, frames, *, images=0, ref_video_frames=(),
              card_gb=None):
    """Will this pass fit on the pod, and how? For the long-pass scheduler: a
    `stream` or `tight` pass is one to run with the card to itself (voice
    engines parked, no judge beside it), an `over` one is one to refuse or cut.
    None for a model with no profile (stills, audio) — nothing is claimed."""
    prof = profile_for(model)
    if prof != "h3":
        return None
    fp = footprint(prof, width, height, frames, weights_gb=POD_H3_WEIGHTS_GB,
                   slice_gb=POD_H3_SLICE_GB, images=images,
                   ref_video_frames=ref_video_frames)
    out = judge(fp, card_gb if card_gb is not None else pod_card_gb(), POD_RAM_GB)
    return {**fp, **out}


def needs_card_alone(check):
    """True when a pass should not share the card with anything: it fits only
    near the ceiling, or only by streaming. The measured case is the 311-frame
    PDD block that fitted alone and died beside a 9GB voice engine."""
    return bool(check) and check.get("verdict") in ("tight", "stream", "over")


def block_cap_ms(default_ms, params):
    """The launch's block ceiling: the model's single-pass ceiling, or a
    shorter one the machine that will render asked for (`hw_max_content_ms`,
    set by the desktop wizard from `memoryBudget.maxFrames`). Never longer than
    the model's own — a machine cannot buy a pass past what H3 renders."""
    try:
        hw = int((params or {}).get("hw_max_content_ms") or 0)
    except (TypeError, ValueError):
        hw = 0
    return min(default_ms, hw) if hw > 0 else default_ms


def graph_shape(graph):
    """(model, width, height, frames, images, ref_video_frames) of an H3 graph,
    or None — the submit-time log reads it off what actually runs."""
    try:
        import timing_facts
        f = timing_facts.graph_facts(graph)
        model = None
        for node in (graph or {}).values():
            ins = (node or {}).get("inputs") or {}
            name = ins.get("unet_name") or ""
            if isinstance(name, str) and "minimax_h3" in name:
                model = "minimax-h3"
                break
        if not model or not f.get("width"):
            return None
        return model, f["width"], f["height"], f["frames"] or 1, f["images_in"], ()
    except Exception:  # noqa: BLE001
        return None


def describe(check):
    """One line for the worker log."""
    if not check:
        return ""
    return (f"memory {check['verdict']}: ~{check['need_gb']}GB of {check['card_gb']}GB "
            f"({check['mpxf']}M px-frames)")


def log_submit(graph):
    """comfy.submit hook: on the POD, say when an H3 graph is about to run
    near or past the card — the line to read beside an OOM, and the record a
    recalibration of these constants is made from. Quiet when it fits with
    headroom, off the pod (the desktop's card is not nvidia-smi's to report),
    and it never raises into a render."""
    try:
        if os.environ.get("MODEL_TIER") != "aws":
            return
        shape = graph_shape(graph)
        if not shape:
            return
        model, w, h, frames, images, refv = shape
        check = pod_check(model, w, h, frames, images=images, ref_video_frames=refv)
        if check and check["verdict"] != "ok":
            from status import log
            log(f"{describe(check)} — {w}x{h} {frames}f, {images} picture(s)")
    except Exception:  # noqa: BLE001
        pass


if __name__ == "__main__":
    import sys
    if "--golden" in sys.argv:
        from pathlib import Path
        here = Path(__file__).resolve().parent.parent
        out = here / "src/lib/__fixtures__/memory_budget_cases.json"
        cases = json.loads(out.read_text())
        for c in cases:
            a = c["in"]
            fp = footprint(a["profile"], a["width"], a["height"], a["frames"],
                           weights_gb=a["weights_gb"], slice_gb=a["slice_gb"],
                           images=a.get("images", 0),
                           ref_video_frames=a.get("ref_video_frames", ()),
                           ram_need_gb=a.get("ram_need_gb"))
            c["out"] = {**fp, **judge(fp, a["vram_gb"], a.get("ram_gb"))}
            c["out"]["max_frames"] = max_frames(
                a["profile"], a["width"], a["height"], weights_gb=a["weights_gb"],
                slice_gb=a["slice_gb"], vram_gb=a["vram_gb"], ram_gb=a.get("ram_gb"),
                images=a.get("images", 0), grid=tuple(a.get("grid", (17, 5))),
                hi=a.get("hi", 719), ram_need_gb=a.get("ram_need_gb"))
        text = json.dumps(cases, indent=2) + "\n"
        if "--check" in sys.argv:
            sys.exit(0 if out.read_text() == text else 1)
        out.write_text(text)
