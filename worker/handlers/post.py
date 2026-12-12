"""Post-processing + storage GC.

gc_sweep: two-phase orphan collection for B2 (invariant #2: the assets table
is the registry — DB-first deletes mean anything in the bucket without a row
is garbage, after a safety window).
  scan  -> diff bucket vs assets.b2_key; unregistered objects older than 48h
           become a manifest at gc/manifest.json (no deletions).
  purge -> delete manifest keys that are STILL unregistered and whose manifest
           is >=7 days old; flags asset rows whose object 404s.

post_* : the finishing passes, per the mastering canon (faces -> restore ->
refine -> frame rate -> grade -> grain; post_chain.POST_ORDER says why the
faces lead). Each is file -> file, so ONE
implementation serves both callers: the standalone `post_*` job and the post
chain a timeline render applies per clip (post_chain.py owns the order).

Every op checks its ComfyUI nodes exist first and fails with an installable
hint rather than a stack trace — but note what those checks are checking for
NOW. SeedVR2 and frame interpolation are CORE ComfyUI (nodes_seedvr.py,
nodes_frame_interpolation.py) and colour match is KJNodes' ColorMatch, all
three of which were on this pod while the gates named third-party packs that
were not; only FaceDetailer needs a pack. So a gate here is a node-id claim
about the live engine and it rots — check /object_info, or the inventory the
worker publishes to B2 (engine_manifest.py), before believing one.

Only `grain` runs without ComfyUI at all.
"""
import json
import os
import time

import comfy
import media
import post_chain
import sb
import staging
from status import log

PROTECTED_PREFIXES = ("modelbackup/", "deploy/", "app-src/", "gc/")
MANIFEST_KEY = "gc/manifest.json"
SCAN_MIN_AGE_S = 48 * 3600
PURGE_MIN_AGE_S = 7 * 24 * 3600


def resolve(kind):
    return {
        "gc_sweep": handle_gc_sweep,
        "image_upscale": handle_image_upscale,
        "post_upscale": handle_post_upscale,
        "post_interpolate": handle_post_interpolate,
        "post_facefix": handle_post_facefix,
        "post_h3_facefix": handle_post_h3_facefix,
        "post_lms": handle_post_lms,
        "post_ltx_refine": handle_post_ltx_refine,
        "post_grain_color": handle_post_grain_color,
    }[kind]


# --------------------------------------------------------------------- gc ----
def _every_row(path):
    """Every row `path` names, past PostgREST's max_rows cap. A bare GET
    returns at most the cap (1000 here) whatever it asks for, and says nothing
    about the rest — and the sweep DELETES whatever its registered set does not
    name, so a registered set read in one request marks every asset past the
    first thousand (and every sidecar of theirs) as garbage. Pages by id and
    stops on an EMPTY page, not a short one: a short page is exactly what a
    smaller cap returns, and treating it as the end is the same bug again."""
    out, off = [], 0
    sep = "&" if "?" in path else "?"
    while True:
        rows = sb.get(f"{path}{sep}order=id&limit=1000&offset={off}")
        if not rows:
            return out
        out.extend(rows)
        off += len(rows)


def handle_gc_sweep(job):
    jid = job["id"]
    phase = (job.get("payload") or {}).get("phase", "scan")
    listing = [{"key": k, "size": s, "mtime_ts": dt.timestamp()}
               for k, s, dt in media.b2_list()]
    # An asset's SIDECARS (its filmstrip sprite, its preview proxy) are named
    # on its meta and live exactly as long as the row: read by JSON path, so
    # the sweep does not pull every asset's peaks to find two keys.
    registered = set()
    for r in _every_row("assets?select=id,b2_key,strip:meta->filmstrip->>key,proxy:meta->>proxy_key"):
        registered.update(k for k in (r.get("b2_key"), r.get("strip"), r.get("proxy")) if k)
    # v1 tables reference keys directly (shots/takes/references_) — keep those
    # alive too until the v1 retirement migration drops them.
    for tbl, col in (("takes", "output_key"), ("references_", "candidate_key"),
                     ("references_", "kept_key"), ("shots", "candidate_key")):
        try:
            for r in sb.get(f"{tbl}?select={col}"):
                if r.get(col):
                    registered.add(r[col])
        except Exception:
            pass

    now = time.time()
    orphans = [o for o in listing
               if o["key"] not in registered
               and not o["key"].startswith(PROTECTED_PREFIXES)
               and now - o["mtime_ts"] > SCAN_MIN_AGE_S]

    if phase == "scan":
        manifest = {"created_at": now,
                    "keys": [{"key": o["key"], "size": o["size"]} for o in orphans]}
        local = f"/tmp/{jid}_manifest.json"
        with open(local, "w") as f:
            json.dump(manifest, f)
        media.b2_put(local, MANIFEST_KEY, content_type="application/json")
        os.remove(local)
        sb.job_patch(jid, {"payload": {**(job.get("payload") or {}),
                                       "result": {"orphans": len(orphans),
                                                  "bytes": sum(o["size"] for o in orphans)}}})
        sb.job_done(jid)
        log(f"JOB DONE gc scan: {len(orphans)} orphan(s) manifested")
        return

    # purge
    local = f"/tmp/{jid}_manifest.json"
    try:
        media.b2_get(MANIFEST_KEY, local)
    except Exception:
        sb.job_done(jid)
        log("gc purge: no manifest — nothing to do")
        return
    with open(local) as f:
        manifest = json.load(f)
    os.remove(local)
    if now - float(manifest.get("created_at", now)) < PURGE_MIN_AGE_S:
        sb.job_done(jid)
        log("gc purge: manifest younger than 7d — skipped")
        return
    victims = [k["key"] for k in manifest.get("keys", [])
               if k["key"] not in registered and not k["key"].startswith(PROTECTED_PREFIXES)]
    for key in victims:
        try:
            media.b2_delete(key)
        except Exception as e:
            log(f"gc delete failed {key}: {e}")
    live_keys = {o["key"] for o in listing}
    missing = [r for r in _every_row("assets?select=id,b2_key,meta") if r["b2_key"] not in live_keys]
    for r in missing:
        sb.patch(f"assets?id=eq.{r['id']}",
                 {"meta": {**(r.get("meta") or {}), "b2_missing": True}})
    sb.job_patch(jid, {"payload": {**(job.get("payload") or {}),
                                   "result": {"purged": len(victims), "flagged_missing": len(missing)}}})
    sb.job_done(jid)
    log(f"JOB DONE gc purge: {len(victims)} deleted, {len(missing)} rows flagged missing")


# ------------------------------------------------------------------- post ----
def _load_source(job):
    payload = job.get("payload") or {}
    aid = payload.get("asset_id")
    if not aid and payload.get("clip_id"):
        clip = sb.get(f"clips?id=eq.{payload['clip_id']}")[0]
        aid = clip["asset_id"]
    asset = sb.asset_by_id(aid)
    if not asset:
        raise ValueError("post source asset not found")
    local = f"/tmp/{job['id']}_src{os.path.splitext(asset['b2_key'])[1] or '.mp4'}"
    media.b2_get(asset["b2_key"], local)
    return asset, local


def _finish(job, asset, out_path, op, meta_extra=None):
    jid = job["id"]
    key = f"post/{op}/{jid}.mp4"
    media.b2_put(out_path, key, ai="generated")
    info = media.probe(out_path)
    row = sb.register_asset(key, "video", project_id=asset.get("project_id"),
                            content_type="video/mp4", bytes_=info["bytes"],
                            width=info["width"], height=info["height"],
                            duration_ms=info["duration_ms"], fps=info["fps"],
                            source_job_id=jid, origin="derived",
                            meta={"post_op": op, "post_of": asset["id"],
                                  **(meta_extra or {})},
                            tags=["post", op])
    sb.job_done(jid, output_asset_id=row["id"])
    log(f"JOB DONE {op} -> {key}")
    return row


def _require_nodes(*names):
    """Fail early with an installable hint when a workflow's nodes aren't in
    this ComfyUI (post packs are optional installs)."""
    info = comfy.object_info()
    missing = [n for n in names if n not in info]
    if missing:
        raise RuntimeError(
            f"ComfyUI is missing node(s) {missing} — install the pack on the pod "
            f"(see the engine window's node-pack install) and retry")


def _combo_values(node, field):
    """The legal values of an installed node's combo input -> tuple.

    TWO SPELLINGS, and reading only the first is how a V3 node's list comes
    back EMPTY. A classic node publishes the options IN PLACE of the type
    (`[["mkl", ...], {...}]`); a V3 node publishes
    `["COMBO", {"options": [...]}]`. That is the same split
    `engine_manifest.trim()` gets wrong, which is exactly why this asks the
    LIVE engine and not the inventory published to B2 — that document can say
    a V3 node exists and cannot say what it offers.

    Empty means "could not tell" (unknown node, unreachable engine, a schema
    neither spelling covers), so a caller must treat it as "do not know"
    rather than "offers nothing".
    """
    spec = (comfy.object_info() or {}).get(node) or {}
    inp = spec.get("input") or {}
    cfg = (inp.get("required") or {}).get(field) or (inp.get("optional") or {}).get(field)
    if not isinstance(cfg, list) or not cfg:
        return ()
    if isinstance(cfg[0], list):
        return tuple(cfg[0])
    opts = cfg[1] if len(cfg) > 1 and isinstance(cfg[1], dict) else {}
    return tuple(opts.get("options") or ())


def _run_workflow_file(job, wf_name, subs, timeout=3600):
    from handlers.common import make_tick
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        "..", "workflows", wf_name)
    path = os.path.normpath(path)
    # Substitute on raw text FIRST: numeric placeholders (__MULT__, __FPS__)
    # sit unquoted, so the file is only valid JSON after substitution.
    with open(path) as f:
        text = f.read()
    for k, v in subs.items():
        text = text.replace(k, str(v))
    graph = json.loads(text)
    graph.pop("_comment", None)
    pid = comfy.submit(graph)
    sb.job_patch(job["id"], {"comfy_prompt_id": pid})
    return comfy.wait(pid, on_tick=make_tick(job), timeout=timeout)


def handle_image_upscale(job):
    """Tile-refine an IMAGE: ESRGAN-family enlarge, then a low-denoise diffusion
    pass over the result in tiles, through Qwen-Edit.

    Distinct from post_upscale below, which is SeedVR2 on VIDEO — different
    input, different pack, different failure mode. Neither substitutes for the
    other, and until now only the video one existed.

    payload: {asset_id, scale?, denoise?, prompt?, steps?, cfg?, loras?}
    `prompt` is optional and usually should be: the tile pass is a refine, and
    a description here steers what the tiles invent. Left empty it sharpens
    what is already there, which is the point.
    """
    jid = job["id"]
    payload = job.get("payload") or {}
    asset, local = _load_source(job)
    if (asset.get("kind") or "") != "image":
        raise ValueError(f"image_upscale needs an image asset, got {asset.get('kind')!r}")
    _require_nodes("UltimateSDUpscale")

    import resolve as R
    import graphs
    mm = R.load_map()
    qe = mm[R.TIER]["image_models"]["qwen-edit"]

    name = _stage_for_comfy(local, "qamba_up", jid)

    from handlers.images import _node_spec
    g = graphs.qwen_upscale_graph(
        qe, name, int(payload.get("seed") or 42),
        prompt=payload.get("prompt") or "",
        negative=payload.get("negative") or "",
        scale=float(payload.get("scale") or 2),
        denoise=float(payload.get("denoise") or 0.2),
        steps=payload.get("steps"), cfg=payload.get("cfg"),
        loras=payload.get("loras"),
        node_spec=_node_spec("TextEncodeQwenImageEditPlus"),
        usdu_spec=_node_spec("UltimateSDUpscale"))

    from handlers.common import make_tick
    log(f"image_upscale {asset.get('width')}x{asset.get('height')} "
        f"x{payload.get('scale') or 2} denoise={payload.get('denoise') or 0.2}")
    out = f"/tmp/{jid}_up.png"
    try:
        pid = comfy.submit(g)
        sb.job_patch(jid, {"comfy_prompt_id": pid})
        outputs = comfy.wait(pid, on_tick=make_tick(job), timeout=3600)
        comfy.fetch_output(outputs, list(outputs.keys()), out)
    finally:
        _unstage(name)

    key = f"post/upscale/{jid}.png"
    media.b2_put(out, key, content_type="image/png", ai="generated")
    width = height = None
    try:
        from PIL import Image
        with Image.open(out) as im:
            width, height = im.size
    except Exception:
        pass
    row = sb.register_asset(key, "image", project_id=asset.get("project_id"),
                            content_type="image/png", bytes_=os.path.getsize(out),
                            width=width, height=height,
                            source_job_id=jid, origin="derived",
                            meta={"post_op": "upscale", "post_of": asset["id"],
                                  "scale": payload.get("scale") or 2,
                                  "denoise": payload.get("denoise") or 0.2},
                            tags=["post", "upscale"])
    sb.job_done(jid, output_asset_id=row["id"])
    log(f"JOB DONE image_upscale -> {key} ({width}x{height})")
    for p in (local, out):
        try:
            os.remove(p)
        except OSError:
            pass
    return row


# ------------------------------------------------------------ post passes ----
# Each pass is file -> file, so the SAME implementation serves both callers: the
# standalone `post_*` job (make me a derived asset of this take) and the post
# chain the timeline render applies per clip (post_chain.py). They used to exist
# only in the second shape — bolted into a handler that loaded an asset and
# registered one — which is why the render could not reach them at all and the
# inspector's toggles had to queue a job apiece to do anything.
#
# `job` is carried only for the progress tick, the cancel check and the
# comfy_prompt_id; nothing here reads its payload.

def _rm(path):
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass


#: What ONE ComfyUI pass may hold at once, as OUTPUT pixel-frames: frames x
#: the width x height the pass produces. A pass reads every frame of its clip
#: as one tensor, so the cost is linear in this number and NOTHING about the
#: edit bounds it — a 12-second shot is a legitimate thing to cut, and it is
#: four times the tensor a 3-second one is.
#:
#: MEASURED on the g7e's 96 GB card (2026-08-24), SeedVR2 at scale 2 over
#: 1280x736, peak read off nvidia-smi through the run:
#:   144 frames ->  542 M px-frames — completed, 353 s
#:   200 frames ->  754 M px-frames — OOM, peak 94055 MiB of 97887
#:   288 frames -> 1085 M px-frames — OOM (the render this bound exists for),
#:                                    84892 MiB live at the throw
#: The 200-frame peak divides out at 124.8 MiB per M px-frames and the model is
#: LINEAR: 754 M x 124.8 is 94055 MiB, which is the observed peak to three
#: figures. So the card's own ceiling is ~750 M and the failure is a wall, not
#: a slope — 144 frames worked with ~30 GB spare and 200 had none.
#:
#: 420 M predicts a 52 GB peak, i.e. ~43 GB of headroom: enough for a model the
#: previous pass has not been asked to give back (LTX 2.5 is 20.5 GB of
#: transformer plus 14.6 GB of text encoder, and this chain runs it between two
#: SeedVR2 passes) and for the coefficient not being identical at every frame
#: size. At 2560x1472 it is 111 frames, i.e. 4.6 s of 24 fps footage.
#:
#: It is a BOUND, not a tuning: the cost of being wrong on the low side is a
#: seam, and the cost of being wrong on the high side is a dead render at the
#: end of an hour of GPU time. `POST_CHUNK_PIXELS` in /etc/neon-worker.env
#: raises or lowers it without a code change.
POST_CHUNK_PIXELS = int(os.environ.get("POST_CHUNK_PIXELS") or 420_000_000)

#: OVERLAPPING WINDOWS, OPT-IN. A long clip is split into windows that each
#: restart the pass's temporal context — SeedVR2's, the refine's, the face
#: tracker's — so an exact partition puts a seam where the context resets
#: mid-shot. With this set to N frames, every window after the first also
#: renders the N frames before its seam, and the two renders of that stretch
#: are crossfaded on a raised-cosine curve. The reference studio overlaps its
#: restore windows the same way (research/maestro2/finishing.md §3.5: an
#: 11-frame carried cache for FlashVSR, an 18-frame cosine blend for faces).
#:
#: OFF BY DEFAULT because no seam has been MEASURED here: the note's own
#: verdict is "measure first", and the overlap costs ~N/window extra frames of
#: the pass plus one encode of the assembled clip (the partition joins with a
#: stream copy). 18 is the value to A/B, on a block of 13 s or more restored at
#: 1.54x — two windows, one seam near 6.9 s. `payload.window_overlap` does the
#: same for one standalone post job, which is how a same-clip A/B runs without
#: a worker restart. A clip that fits one window is untouched either way.
POST_WINDOW_OVERLAP = int(os.environ.get("POST_WINDOW_OVERLAP") or 0)

#: The ops whose applier splits a long clip into windows — the set whose cache
#: entries an overlap setting can change (handlers/render.op_hash). Pinned
#: against the `_windowed(` call sites by test_window_overlap.py.
WINDOWED_OPS = ("lms", "h3_facefix", "upscale", "ltx_refine")


def plan_windows(frames, out_px_per_frame, *, budget=None, overlap=0):
    """How to split `frames` so no single pass exceeds the budget.

    -> [(start_frame, end_frame)] over the clip, or [] when it all fits in one
    pass — which is the answer for every clip short enough that nothing about
    the render changes.

    The last window's end is None, i.e. "to the end of the file". The frame
    count reaching here is duration x fps (ffprobe gives no exact count on
    these files without decoding them), so it can be a frame out; an open last
    window means that error can never drop the final frame of a clip.

    Windows are EVEN rather than "fill the budget then take the remainder":
    a 300-frame clip at a 127-frame cap becomes 3 x 100 instead of 127 + 127 +
    46, so the seams fall in comparable material and the runt window — which
    is the one whose restore has least temporal context — does not exist.

    `overlap` > 0 starts every window after the first that many frames EARLY,
    so consecutive windows share a stretch the caller can crossfade. The
    partition is sized against the budget MINUS the overlap, so a window with
    its extra lead-in still fits; an overlap the budget cannot hold (a window
    would have no frames of its own) falls back to the exact partition. With
    overlap 0 the answer is exactly what it always was.
    """
    budget = int(budget or POST_CHUNK_PIXELS)
    cap = max(1, budget // max(1, int(out_px_per_frame)))
    frames = max(1, int(frames))
    if frames <= cap:
        return []
    o = max(0, int(overlap or 0))
    if o and cap - o <= o:
        o = 0
    part = cap - o
    n = -(-frames // part)                      # windows, ceil
    size = -(-frames // n)                      # evened out over them
    if o >= size:
        o = 0
    starts = [i * size for i in range(n) if i * size < frames]
    # The open end goes on whichever window is LAST after that filter, not on
    # window n-1: an evened size can leave the final slot empty, and a closed
    # last window would then cut the clip at the estimated frame count.
    return [(a - o if j else a, None if j == len(starts) - 1 else starts[j + 1])
            for j, a in enumerate(starts)]


def window_overlap(plan):
    """The overlap `plan_windows` actually planned: how far window 1 starts
    before window 0 ends, 0 for an exact partition or a single window."""
    if len(plan) < 2 or plan[0][1] is None:
        return 0
    return max(0, int(plan[0][1]) - int(plan[1][0]))


def blend_graph(lengths, overlap):
    """-> (filter_complex, out_label) crossfading consecutive windows.

    `lengths[j]` is window j's frame count (None for the last, which is open).
    Window j >= 1 opens on the `overlap` frames window j-1 closes on; those two
    renders of one stretch are mixed with a raised-cosine weight that runs from
    near 0 to near 1 across the stretch — neither end is a pure copy of one
    side, so the handover has no step. Every other frame is taken from exactly
    one window, so the clip keeps its length.
    """
    o, k = int(overlap), len(lengths)
    parts, seq = [], []
    for j, n in enumerate(lengths):
        last = j == k - 1
        has_head, has_tail = j > 0, not last
        branches = 1 + has_head + has_tail
        src = f"[{j}:v]"
        labels = [f"s{j}_{b}" for b in range(branches)]
        if branches > 1:
            parts.append(f"{src}split={branches}" + "".join(f"[{x}]" for x in labels))
            src_of = [f"[{x}]" for x in labels]
        else:
            src_of = [src]
        body_start = o if has_head else 0
        body_end = (int(n) - o) if has_tail else None
        i = 0
        if has_head:
            parts.append(f"{src_of[i]}trim=end_frame={o},setpts=PTS-STARTPTS[h{j}]")
            i += 1
        rng = f"start_frame={body_start}" + ("" if body_end is None else f":end_frame={body_end}")
        parts.append(f"{src_of[i]}trim={rng},setpts=PTS-STARTPTS[b{j}]")
        i += 1
        if has_tail:
            parts.append(f"{src_of[i]}trim=start_frame={int(n) - o}:end_frame={int(n)},"
                         f"setpts=PTS-STARTPTS[t{j}]")
        if has_head:
            w = f"(0.5-0.5*cos(PI*(N+1)/{o + 1}))"
            parts.append(f"[t{j - 1}][h{j}]blend=all_expr='A+(B-A)*{w}'[x{j}]")
            seq.append(f"[x{j}]")
        seq.append(f"[b{j}]")
    parts.append("".join(seq) + f"concat=n={len(seq)}:v=1:a=0[vout]")
    return ";".join(parts), "[vout]"


def _windowed(job, src, dst, run, *, out_px_per_frame, label, budget=None,
              cancel_check=None, overlap=None):
    """Run `run(in_path, out_path, tag)` over `src`, in windows that fit in VRAM.

    `tag` is "" for a clip that fits and "w0", "w1"… per window — the runner
    stages files into ComfyUI's input dir by name, and two windows of one clip
    would otherwise stage over each other.

    Transparent when the clip fits: `run` is called once, on the file it was
    given, and no extra encode happens. Only a clip over the budget is split.

    THE PICTURE IS CONCATENATED AND THE SOUND COMES BACK FROM THE SOURCE. Both
    windowed passes leave the soundtrack alone by design — SeedVR2 rides the
    take's audio straight through `CreateVideo`, and `ltx_refine` deliberately
    keeps the source's own rather than the one LTX generates — so re-muxing the
    whole track is not a substitution, it is the same audio arriving in one
    piece instead of N. Joining the windows' audio instead would put an
    encoder-priming gap at every seam, which is audible where a seam in a
    restored PICTURE is not.

    By default windows do not overlap: an exact partition concatenates with
    `-c copy`, so the split costs one encode of the input and no generation at
    all on the way out. `overlap` (POST_WINDOW_OVERLAP, off by default) is the
    escalation for a seam that shows: each window after the first also renders
    the frames before its seam and the two renders are crossfaded
    (`blend_graph`), which costs those frames of the pass and one encode of
    the joined clip.
    """
    info = media.probe(src) or {}
    fps = float(info.get("fps") or 0) or 24.0
    frames = max(1, int(round((info.get("duration_ms") or 0) / 1000.0 * fps)))
    want = POST_WINDOW_OVERLAP if overlap is None else max(0, int(overlap))
    plan = plan_windows(frames, out_px_per_frame, budget=budget, overlap=want)
    if not plan:
        return run(src, dst, "")
    ovl = window_overlap(plan)
    # Splitting turns one long pass into several minutes of ffmpeg either side
    # of each one, and a cancel pressed during that should land — same shape as
    # apply_grain's.
    cancel_check = cancel_check or ((lambda: sb.cancel_requested(job["id"]))
                                    if job else None)

    log(f"post {label}: {frames} frames x {int(out_px_per_frame):,} px is over "
        f"the {int(budget or POST_CHUNK_PIXELS):,} px-frame budget — "
        f"{len(plan)} windows"
        + (f", {ovl}-frame crossfaded overlaps" if ovl else ""))
    has_aud = media.has_audio(src)
    made, joins = [], []
    listf, joined = dst + ".cat.txt", dst + ".cat.mp4"
    try:
        for i, (a, b) in enumerate(plan):
            win = f"{dst}.w{i}.mp4"
            rng = f"start_frame={a}" + ("" if b is None else f":end_frame={b}")
            args = ["-i", src, "-vf", f"trim={rng},setpts=PTS-STARTPTS"]
            if has_aud:
                at = f"start={a / fps:.6f}" + ("" if b is None else f":end={b / fps:.6f}")
                args += ["-af", f"atrim={at},asetpts=PTS-STARTPTS"]
            # crf 16, as everywhere an intermediate is about to be read by a
            # model: this is the input to a restore, and an artefact here is
            # detail the restore will sharpen.
            args += ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16",
                     "-preset", "veryfast"]
            args += (["-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000"]
                     if has_aud else ["-an"])
            media.run_ff(args + [win], f"{label}-window", cancel_check)
            out, vid = f"{dst}.o{i}.mp4", f"{dst}.o{i}.v.mp4"
            made += [out, vid]    # tracked before the run, so a failure cleans up
            try:
                run(win, out, f"w{i}")
                # THE WINDOW'S OWN AUDIO IS STRIPPED BEFORE THE JOIN, and this
                # is not tidiness. The concat demuxer offsets each segment by
                # the PREVIOUS file's container duration, and an encoder leaves
                # a video+audio mp4 a few ms longer than its picture — so three
                # windows joined with their audio on gave a 12.500s clip a
                # 12.529s container, and the body render's `fps=` filter then
                # duplicated a frame to fill the gap. Measured end to end
                # against real ffmpeg: 300 frames in, 301 out, i.e. the cut
                # walks by a frame per chunked clip. `-c:v copy`, so it costs a
                # remux and no generation, and the track is re-muxed whole
                # below anyway.
                media.run_ff(["-i", out, "-c:v", "copy", "-an", vid],
                             f"{label}-strip", cancel_check)
                joins.append(vid)
            finally:
                _rm(win)   # the window is spent as soon as the pass has read it
        video = joined if has_aud else dst
        if ovl:
            _blend_join(joins, [None if b is None else b - a for a, b in plan],
                        ovl, video, label, cancel_check)
        else:
            with open(listf, "w") as f:
                for o in joins:
                    f.write(f"file '{o}'\n")
            media.run_ff(["-f", "concat", "-safe", "0", "-i", listf,
                          "-c:v", "copy", "-an", "-movflags", "+faststart", video],
                         f"{label}-join", cancel_check)
        if has_aud:
            media.replace_audio(joined, src, dst, cancel_check=cancel_check)
        return dst
    finally:
        for p in made + [listf, joined]:
            _rm(p)


def _blend_join(parts, lengths, overlap, out, label, cancel_check=None):
    """Join overlapping window renders into one picture (no audio — the caller
    re-muxes the source's whole track, as it does for a partition).

    The crossfade trims by FRAME COUNT, so it needs each closed window to have
    come back exactly as long as it went in. Every windowed pass preserves its
    frame count by design; if one ever does not, crossfading by index would
    blend the wrong frames, so the join falls back to dropping each window's
    lead-in and butting them together — the partition's result, with a line
    saying why."""
    counts = [media.video_stream_facts(p)["frames"] for p in parts[:-1]]
    exact = all(c == n for c, n in zip(counts, lengths[:-1]))
    args = []
    for p in parts:
        args += ["-i", p]
    if exact:
        graph, lab = blend_graph(lengths, overlap)
    else:
        log(f"post {label}: a window came back {counts} frames against "
            f"{lengths[:-1]} planned — butting the windows instead of crossfading")
        chains = [f"[0:v]setpts=PTS-STARTPTS[b0]"] + [
            f"[{j}:v]trim=start_frame={int(overlap)},setpts=PTS-STARTPTS[b{j}]"
            for j in range(1, len(parts))]
        graph = ";".join(chains) + ";" + "".join(f"[b{j}]" for j in range(len(parts))) \
            + f"concat=n={len(parts)}:v=1:a=0[vout]"
        lab = "[vout]"
    # The windows are labelled on the way in, so tagging the join cannot
    # convert them (media.COLOR_TAGS).
    labels = []
    for j, p in enumerate(parts):
        fill = media.color_label(p)
        if fill:
            labels.append(f"[{j}:v]{fill}[in{j}]")
            graph = graph.replace(f"[{j}:v]", f"[in{j}]")
    graph = ";".join(labels + [graph])
    media.run_ff(args + ["-filter_complex", graph, "-map", lab,
                         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "12",
                         "-preset", "veryfast"] + media.COLOR_TAGS
                 + ["-an", "-movflags", "+faststart", out],
                 f"{label}-blend-join", cancel_check)
    return out


def _stage_for_comfy(local, prefix, jid):
    """Copy a source into ComfyUI's input dir; return the name to reference.

    The job id in the name is not decoration — it is what lets
    `staging.sweep_job` collect this file at the end of the job whether or not
    the pass below remembered its own `finally`. Keep it in any new stager.
    """
    import shutil
    name = f"{prefix}_{jid}{os.path.splitext(local)[1] or '.mp4'}"
    shutil.copy(local, os.path.join(staging.input_dir(), name))
    return name


def _unstage(name):
    """Drop a staged input once the graph has read it.

    ComfyUI's `input/` is on the pod's ROOT volume, which is the small one, and
    a staged clip is 3-10 MB. `worker.run_job` sweeps the whole job at the end
    either way, so this is about the PEAK rather than the total: `apply_upscale`
    and `apply_ltx_refine` stage once per WINDOW, so a long clip would otherwise
    hold several copies of itself at once. The graph has finished and its output
    has been fetched by the time this runs, so the file is dead.
    """
    staging.unstage(name)


def _run_graph(job, graph, timeout=3600):
    """Submit a BUILT graph (worker/graphs.py) and wait. The sibling of
    _run_workflow_file for passes whose wiring is conditional — an optional
    reference image, an optional latent upsample — which string substitution
    over a static file cannot express."""
    from handlers.common import make_tick
    pid = comfy.submit(graph)
    sb.job_patch(job["id"], {"comfy_prompt_id": pid})
    return comfy.wait(pid, on_tick=make_tick(job), timeout=timeout)


def _comfy_out(job, outputs, dst, cap_h=None):
    """Fetch the graph's video output and normalise it for the next hop.

    `cap_h` is the frame the render is heading for — see
    `media.transcode_chain`, which capped every intermediate at 1080 tall and
    so made the whole chain unable to deliver above 1080p. It is threaded
    explicitly through every applier rather than stashed on `job`: a
    cross-cutting value hidden in the job dict is one a new pass forgets to
    read, and the symptom is a silently smaller picture."""
    raw = dst + ".raw.mp4"
    comfy.fetch_output(outputs, list(outputs.keys()), raw)
    kw = {} if cap_h is None else {"cap_h": cap_h}
    media.transcode_chain(raw, dst, **kw)
    _rm(raw)
    return dst


def _image_model():
    """The studio's image model entry — what FaceDetailer re-samples through.

    NAMES THE ENTRY WHEN IT IS ABSENT, because on the DESKTOP it is: the
    generated map drops `krea2` ("the engine window cannot download
    Qwen3VL4B/qwen3vl-4b-abliterated_bf16.safetensors"), so this pass genuinely
    cannot run on a local render. A bare KeyError there is a traceback naming a
    dictionary key, arriving after every earlier pass in the chain has already
    spent its GPU time. `resolve.py` states every other missing-model refusal
    this way for the same reason.
    """
    import resolve as R
    mm = R.load_map()
    try:
        entry = mm[R.TIER]["image_models"]["krea2"]
        R.refuse_unrunnable("image model", "krea2", entry)
        return entry
    except KeyError:
        raise RuntimeError(
            f"the face detailer re-samples through krea2, and tier {R.TIER!r} "
            "has no such image model — on the desktop that pass is not "
            "available, so render this cut on the studio's cloud or turn "
            "Face Detailer off") from None


def seedvr2_model(key):
    """A SeedVR2 model KEY -> the filename on the box.

    Keys, not filenames, for `style_loras`' reason: a settings row holding a
    filename is a render that dies inside ComfyUI on an enum once the box is
    re-fetched. A value that already looks like a weights file is passed
    through, the same escape hatch `resolve.lora_stack` keeps for something
    dropped on the pod by hand.

    An unknown key RAISES rather than falling back to 3B. Every other silent
    substitution in this file is one somebody has had to diagnose from the
    picture — and "the 7B pass looks exactly like the 3B pass" is the worst
    possible symptom, because the render succeeded.
    """
    import graphs
    if not key:
        return graphs.SEEDVR2_MODELS[graphs.SEEDVR2_DEFAULT]
    if str(key).endswith(".safetensors"):
        return str(key)
    try:
        return graphs.SEEDVR2_MODELS[str(key)]
    except KeyError:
        raise RuntimeError(
            f"unknown SeedVR2 model {key!r} — have "
            f"{', '.join(sorted(graphs.SEEDVR2_MODELS))}") from None


#: Whether the tracker splits at hard cuts, and `none` is MEASURED rather than
#: inherited — it is also the pack's own default, and the obvious argument for
#: changing it is wrong on the evidence.
#:
#: The argument: a timeline clip is not reliably one shot (every `spliced` take
#: the assembly screen publishes is several), and with `none` the pack says
#: continuity "runs straight through a real cut onto whichever face is nearest
#: the last position, which may be anyone". So splitting looks free — it even
#: costs no second decode.
#:
#: MEASURED on Rei EP03 b11 (2026-09-05, 288 frames, same seed, cuts the only
#: variable), and it moved BOTH axes the wrong way:
#:   face Δ/frame   0.980x source -> 1.014x   (steadier than the footage -> less)
#:   large faces    0.0110 -> 0.0206          (vs a 0.0062 re-encode floor)
#: i.e. it roughly DOUBLED the disturbance to the close-ups the per-frame
#: denoise ramp exists to leave alone, and the blue hair streak — this
#: character's identity marker — visibly thins on them.
#:
#: The cause is in the tracker's own warning: 10 cuts -> 11 shots, and
#: smoothing runs PER SHOT, so a shot shorter than the 21/51-frame smoothing
#: windows gets less smoothing than the rest and the crop shivers. Smoothed
#: box jitter went 3.31 -> 4.87 px/frame.
#:
#: AND IT IS NOT A THRESHOLD ARTIFACT, which is the tuning the pack points at.
#: Sweeping AdaptiveDetector over the same frames (seconds, no render):
#: 3.0 -> 10 cuts, 4.0 -> 4, 5.0 -> 3, 6.0 and 8.0 -> 2 — and the SHORTEST SHOT
#: is 13 frames at every one of them, because the cuts at frame 67 and 80 are
#: genuinely 13 apart. Raising the threshold stops the over-splitting and
#: cannot stop the shivering. Sweep before rendering an arm; the detector is
#: cheap and the render is ten minutes.
#:
#: Kept as a parameter (`payload.cuts`, or `H3_FACE_CUTS` in
#: /etc/neon-worker.env) rather than a project setting: the case it was written
#: for — a clip of a FEW LONG shots — is real and simply is not this clip, and
#: a UI control for a setting measured harmful with no measured win is rope.
H3_FACE_CUTS_DEFAULT = os.environ.get("H3_FACE_CUTS") or "none"


def h3_face_canvas(key):
    """A canvas KEY -> the pixel size the H3 face pass generates at, or None
    for the pack's own auto sizing (from the largest crop, capped at 768).

    Keys rather than a number, `seedvr2_model`'s rule: cost here scales with
    AREA — 768 is 2.25x the latent tokens of 512 — so this is the setting most
    able to turn a hero-shot pass into an unrenderable one, and an unknown
    value RAISES instead of picking a size nobody asked for.
    """
    import graphs
    if key in (None, ""):
        # NOT `auto`. A caller that names nothing gets the SHIPPED DEFAULT, the
        # same value `POST_OPTS` sends — measured 2026-09-05 as the best of the
        # four. Reading an absent argument as `auto` instead put a direct call
        # (and `handle_post_h3_facefix` with no `canvas` in its payload) on the
        # arm that came back SOFTEST, while the post chain got 768: two callers
        # of one function rendering differently, with nothing saying so. Found
        # by running it, not by review.
        key = graphs.H3_FACE_CANVAS_DEFAULT
    if key == "auto":
        return None
    try:
        return graphs.H3_FACE_CANVASES[str(key)]
    except KeyError:
        raise RuntimeError(
            f"unknown H3 face canvas {key!r} — have "
            f"{', '.join(sorted(graphs.H3_FACE_CANVASES))}") from None


def apply_upscale(job, src, dst, *, scale=2, seed=0, color_correction="lab",
                  model=None, steps=None, cfg=None, denoise=None, cap_h=None,
                  window_overlap=None):
    """SeedVR2 restore.

    `model` is a key from `graphs.SEEDVR2_MODELS` — 3B by default, 7B where it
    has been fetched. The 7B is the same architecture, the same one-step
    recipe and the same VAE, so it changes nothing here but the file: it is
    ~8.3GB against 3.5 and correspondingly slower, and whether it is BETTER on
    this studio's footage is unmeasured. Pick it per project, A/B one shot.

    CORE NODES — this pass spent its life gated on `_require_nodes("SeedVR2")`,
    the node id of numz's ComfyUI-SeedVR2_VideoUpscaler, a pack this pod has
    never had. SeedVR2 landed in ComfyUI CORE at v0.28.0 (PR #14424) under
    entirely different node ids, so the gate could never pass and the toggle
    was labelled "pack is not installed" while the capability was sitting
    there. What was genuinely missing was the WEIGHTS —
    the engine window's model list seedvr2.
    """
    # EVERY SeedVR2 checkpoint here is int8_convrot (`graphs.SEEDVR2_MODELS`,
    # pinned), and an Apple silicon GPU cannot run int8 in this engine — the
    # native `aten::_int_mm` it would take is not implemented on MPS. Refused
    # BEFORE staging, the way a missing file is, rather than at the first
    # sampling step with the rest of the chain's time already spent. The
    # browser twin is `engineCatalog.POST_PROCESS`'s `precision`.
    import resolve as R
    if R.host_mps():
        raise RuntimeError(
            "SeedVR2's checkpoints are int8, which Apple silicon's GPU cannot run "
            "in this engine — render the upscale in the cloud, or turn it off")
    _require_nodes("SeedVR2Preprocess", "SeedVR2Conditioning", "SeedVR2PostProcessing")
    import graphs
    kw = {k: v for k, v in
          dict(steps=steps, cfg=cfg, denoise=denoise).items()
          if v is not None}
    kw["model"] = seedvr2_model(model)

    def one(inp, outp, tag):
        name = _stage_for_comfy(inp, "qamba_up", job["id"] + tag)
        try:
            outputs = _run_graph(job, graphs.seedvr2_graph(
                name, scale=float(scale), seed=int(seed),
                color_correction=color_correction, **kw))
            return _comfy_out(job, outputs, outp, cap_h)
        finally:
            _unstage(name)

    # The pass renders at scale x the source frame, and that product is what
    # has to fit — the enlarge is a plain lanczos resize done INSIDE the graph,
    # so the tensor SeedVR2 works on is already the big one.
    info = media.probe(src) or {}
    px = int((info.get("width") or 1280) * float(scale)) \
        * int((info.get("height") or 720) * float(scale))
    return _windowed(job, src, dst, one, out_px_per_frame=px, label="upscale",
                     overlap=window_overlap)


#: THE INTERPOLATION GATE: which consecutive source pairs get NO synthesized
#: frames between them. Interpolating across a hard cut blends two shots into
#: a ghost frame, and an H3 block routinely holds hard cuts inside ONE take
#: ([Shot N]), so a slow-motion or >24 fps clip of a multi-shot block carries
#: one ghost per cut. A gated pair has its in-between frames replaced by the
#: pair's own left frame — held, never synthesized — so no output frame is a
#: blend of two shots and the clip's length is unchanged.
#:
#: The reference studio gates at SSIM < 0.2 (cut) and > 0.996 (duplicate) on a
#: Gaussian-window SSIM of 32x32 RGB thumbnails (research/maestro2/
#: finishing.md §3.9). Those numbers do NOT carry over to ffmpeg's SSIM on
#: this studio's takes, and they fail in both directions — MEASURED on 14 real
#: Undertow takes (3,239 consecutive pairs, 2026-09-25):
#:   * every pair below 0.6 thumbnail-SSIM was a hard cut (21 pairs, 0.133 to
#:     0.518; ten checked by eye), while every non-cut pair scored 0.749 or
#:     more — so 0.2 would have caught 5 of the 21 cuts;
#:   * ordinary motion pairs sit ABOVE 0.996 in most takes (median pair 0.99+,
#:     and 247 of 322 pairs in one take), so a 0.996 duplicate gate would hold
#:     most of a slow-motion clip on repeated frames — the pass switched off.
#: So a cut is thumbnail-SSIM < 0.6, and a duplicate is decided on a DIFFERENT
#: measure: luma PSNR >= 50 dB at 256 px wide. On the same takes that is 1-2
#: pairs per clean take (near-static, where holding and interpolating look the
#: same) against ~37 per take in the synthetic freeze clips of the same shots.
#: Both are env-overridable for an A/B without a deploy.
INTERP_CUT_SSIM = float(os.environ.get("INTERP_CUT_SSIM") or 0.6)
INTERP_DUP_PSNR = float(os.environ.get("INTERP_DUP_PSNR") or 50.0)


def interp_holds(pairs, multiplier, *, cut_ssim=None, dup_psnr=None):
    """-> ([(first, last)], cuts, dups): the OUTPUT frame ranges to hold on
    their left source frame, for `pairs` from `media.pair_similarity`.

    Core's FrameInterpolate lays N source frames out as (N-1)*m + 1 frames with
    source frame k at output k*m and the pair's m-1 synthesized frames after it
    (read off comfy_extras/nodes_frame_interpolation.py), so the in-betweens of
    pair i are output frames i*m+1 .. i*m+m-1 and the frame they are held on is
    output i*m — a source frame, never a synthesized one."""
    cut = INTERP_CUT_SSIM if cut_ssim is None else float(cut_ssim)
    dup = INTERP_DUP_PSNR if dup_psnr is None else float(dup_psnr)
    m = int(multiplier)
    ranges, cuts, dups = [], 0, 0
    if m < 2:
        return ranges, cuts, dups
    for i, (ssim, psnr) in enumerate(pairs or []):
        is_cut = ssim < cut
        is_dup = (not is_cut) and psnr >= dup
        if is_cut or is_dup:
            ranges.append((i * m + 1, i * m + m - 1))
            cuts += int(is_cut)
            dups += int(is_dup)
    return ranges, cuts, dups


def hold_filter(ranges, rate):
    """-> the filter that holds `ranges` of output frames on the frame before
    them: DROP them with `select` (timestamps untouched) and let `fps` refill
    the gaps on the stream's own grid, which it does by repeating the previous
    frame. Two old, stable filters — no frame-replacement filter a 4.4-era
    ffmpeg might not carry. The quotes keep the commas inside the expression
    from splitting the filterchain."""
    terms = "+".join(f"between(n,{int(a)},{int(b)})" for a, b in ranges)
    return f"select='not({terms})',fps=fps={rate}"


def apply_interpolate(job, src, dst, *, multiplier=2, src_fps=24, model=None,
                      cap_h=None):
    """Frame interpolation. CORE nodes too — same story as the upscale above:
    the gate named ComfyUI-Frame-Interpolation's `RIFE VFI`, which is not
    installed here and has not been needed since core absorbed the feature as
    comfy_extras/nodes_frame_interpolation.py. This pass advertised itself as
    AVAILABLE (postChain.ts set no `unavailable` on it), so unlike the other
    two it did not warn — it just failed at render time.

    GATED at cuts and duplicate frames (INTERP_CUT_SSIM): the pairs are scored
    on the source before the graph runs, and the gated in-betweens are held in
    the same encode that normalises the output — a clip with no cut and no
    duplicate takes exactly the path it always did."""
    _require_nodes("FrameInterpolationModelLoader", "FrameInterpolate")
    import graphs
    m = int(multiplier)
    cancel = (lambda: sb.cancel_requested(job["id"])) if job else None
    try:
        pairs = media.pair_similarity(src, cancel_check=cancel)
    except InterruptedError:
        raise
    except Exception as e:  # noqa: BLE001 — the gate is a repair, not the pass
        log(f"interpolate: could not score the frame pairs ({e}) — "
            f"interpolating ungated")
        pairs = []
    holds, cuts, dups = interp_holds(pairs, m)
    name = _stage_for_comfy(src, "qamba_interp", job["id"])
    kw = {"model": model} if model else {}
    try:
        outputs = _run_graph(job, graphs.frame_interp_graph(
            name, multiplier=m, fps=float(src_fps or 24) * m, **kw))
        if not holds:
            return _comfy_out(job, outputs, dst, cap_h)
        raw = dst + ".raw.mp4"
        comfy.fetch_output(outputs, list(outputs.keys()), raw)
        try:
            facts = media.video_stream_facts(raw)
            want = len(pairs) * m + 1
            if facts["frames"] != want or not facts["rate"]:
                # The index arithmetic assumes the node saw the frames ffmpeg
                # scored. If the counts disagree, holding by index would freeze
                # the wrong frames — so the gate stands down and says why.
                log(f"interpolate: output has {facts['frames']} frames where "
                    f"{want} were expected — cut/duplicate gate skipped")
                kw2 = {} if cap_h is None else {"cap_h": cap_h}
                media.transcode_chain(raw, dst, **kw2)
            else:
                log(f"interpolate: holding {len(holds)} pair(s) on their own frame "
                    f"— {cuts} cut(s), {dups} duplicate(s)")
                kw2 = {} if cap_h is None else {"cap_h": cap_h}
                media.transcode_chain(raw, dst, pre_vf=hold_filter(holds, facts["rate"]),
                                      **kw2)
        finally:
            _rm(raw)
        return dst
    finally:
        _unstage(name)


def apply_facefix(job, src, dst, *, seed=0, denoise=0.4, prompt="",
                  detector="bbox/face_yolov8m.pt", steps=None, cfg=None,
                  cap_h=None):
    """FaceDetailer per-frame. The ONE post pass that genuinely needed a new
    pack (ComfyUI-Impact-Pack + Impact-Subpack for the detector), installed
    with torch/torchvision/numpy pinned to the venv's CUDA builds — see
    the engine window's node-pack install for why that pin is load-bearing.

    Expensive: one diffusion pass per detected face per frame."""
    _require_nodes("FaceDetailer", "UltralyticsDetectorProvider")
    from handlers.images import _node_spec
    import graphs
    name = _stage_for_comfy(src, "qamba_face", job["id"])
    try:
        outputs = _run_graph(job, graphs.facefix_graph(
            _image_model(), name, seed=int(seed), detector=detector,
            denoise=float(denoise), steps=steps, cfg=cfg, prompt=prompt,
            node_spec=_node_spec("FaceDetailer")))
        return _comfy_out(job, outputs, dst, cap_h)
    finally:
        _unstage(name)


def face_plates_for_block(block_id, limit=None):
    """-> the FACE PLATES of the characters a block staged, in its ref plan's
    order, one per person and at most `limit` (graphs.H3_FACE_MAX_FACES).

    The face plate specifically — `bible_assets` role `face`, never the
    six-view turnaround a block stages for identity: a face crop restored
    toward a grid of six views is restored toward a picture of a sheet. A
    variant with no face plate of its own follows `doc.variant_of` to its
    parent's, the walk every other reference path takes, and an archived
    sheet (`slot >= 90`) is never one. A character with no face plate
    anywhere is left out rather than guessed at; an empty list is the face
    pass's own fallback, the sharpest crop of the track. A clip with no block
    (imported media) is that fallback too.
    """
    import graphs
    if not block_id:
        return []
    limit = graphs.H3_FACE_MAX_FACES if limit is None else int(limit)
    rows = sb.get(f"generation_blocks?id=eq.{block_id}&select=ref_plan")
    plan = ((rows[0] if rows else {}) or {}).get("ref_plan") or []
    out, seen = [], set()
    for ent in plan:
        eid = (ent or {}).get("entry_id")
        if (ent or {}).get("purpose") != "character" or not eid or eid in seen:
            continue
        seen.add(eid)
        aid = _face_plate(eid)
        if aid and aid not in out:
            out.append(aid)
        if len(out) >= limit:
            break
    return out


def _face_plate(entry_id):
    """One entry's live face plate, or its parent's for a variant with none."""
    def plate(eid):
        rows = sb.get(f"bible_assets?entry_id=eq.{eid}&role=eq.face&slot=lt.90"
                      f"&order=slot&limit=1&select=asset_id")
        return rows[0]["asset_id"] if rows else None
    aid = plate(entry_id)
    if aid:
        return aid
    rows = sb.get(f"bible_entries?id=eq.{entry_id}&select=doc")
    parent = ((rows[0].get("doc") or {}).get("variant_of") if rows else None)
    return plate(parent) if parent else None


def to_h3_grid(inp, out, *, fps=24):
    """-> (path, n, grid): the clip padded UP to H3's 17n+5 frame grid by cloning its
    last frame (its sound padded with silence), or `inp` itself when it is on the
    grid already. `n` is the clip's own frame count and `grid` what H3 renders.

    THE FACE PASS LEFT THIS TO THE PACK, AND THE PACK'S PADDING CAME BACK AS NOISE.
    ComfyUI-H3-FaceRefine rounds an off-grid clip up inside the graph ("the 8 extra
    frames get padded with reference content, refined, then discarded on stitch"),
    and on a 48-frame window of Undertow b27 the last ~10 frames came back as a
    block of coloured noise over the face (2026-09-26) — in both finishing orders
    and with the face pass alone. The LMS pass has always conformed its input to
    the grid itself (`lms_frames`); this is that, so a clip reaches the graph with
    nothing to pad."""
    import h3_timing
    n = media.frame_count(inp) or 0
    grid = h3_timing.pad17(n) if n else 0
    if not n or grid == n:
        return inp, n, grid
    audio = media.has_audio(inp)
    # `-t`, not `-frames:v`: on the pod's ffmpeg 4.4 a frame limit ends the WHOLE
    # output when the picture reaches it, so the padded sound stopped at 2.03 s
    # under a 2.33 s picture (measured). The duration bounds both streams.
    dur = f"{grid / float(fps):.6f}"
    args = ["-i", inp, "-vf", f"tpad=stop_mode=clone:stop={grid - n}", "-t", dur]
    args += (["-af", f"apad=whole_dur={dur}", "-c:a", "aac", "-b:a", "192k"]
             if audio else ["-an"])
    media.run_ff(args + ["-c:v", "libx264", "-crf", "12", "-preset", "veryfast",
                         "-pix_fmt", "yuv420p", out], "h3-grid")
    return out, n, grid


def cut_to_frames(inp, out, n, *, fps=24):
    """The first `n` frames of `inp` (and the sound under them) — undoes `to_h3_grid`."""
    audio = media.has_audio(inp)
    media.run_ff(["-i", inp] + media.content_cut_args(0, n, 0, n * 1000.0 / fps, audio=audio)
                 + ["-c:v", "libx264", "-crf", "12", "-preset", "veryfast", "-pix_fmt", "yuv420p"]
                 + (["-c:a", "aac", "-b:a", "192k"] if audio else ["-an"]) + [out], "h3-grid-cut")


def apply_h3_facefix(job, src, dst, *, seed=0, denoise=None, canvas=None,
                     crop_factor=None, steps=None, cuts=None,
                     detector="bbox/face_yolov8m.pt", cap_h=None,
                     window_overlap=None, recipe=None, faces=None,
                     turbo_strength=None):
    """Face refine through H3 itself — the temporally coherent face pass.

    `apply_facefix` above inpaints every frame INDEPENDENTLY through an image
    model. This tracks the face, crops it so the head fills a canvas, and
    re-samples the whole crop sequence in ONE H3 pass, then composites it
    back. They are alternatives, never a stack: two passes re-deciding the
    same pixels is a face rewritten twice, and `post_chain.chain_conflict`
    refuses the pair before a render starts.

    THE PACK FAILS OPEN WITHOUT INSIGHTFACE, which is the one thing to know
    before trusting a result. Its own README says identity matching "won't
    error if InsightFace is missing but the outputs will be much better with
    it installed" — so a pod that never fetched `buffalo_l` renders this
    perfectly happily and tracks the wrong face whenever two people are in
    shot. `bash the engine window's model list insightface` is the fix; nothing here can
    detect the difference, which is exactly why it is written down.

    WINDOWED ON H3's OWN CEILING rather than the restore's pixel budget. At a
    768 canvas the 420M px-frame budget would allow ~712 frames and H3's
    legal maximum is 365 (`h3_timing.MAX_FRAMES`), so the frame count is what
    binds and a longer clip is split. A split RESTARTS THE TRACK, so the
    smoothed trajectory has a discontinuity at the seam — the one place this
    pass is worse than an unsplit one, and it only reaches clips over ~15s.

    `recipe` is graphs.H3_FACE_RECIPES; None is the standard one. The
    reference recipe restores each face toward a picture — `faces` is the
    list of face-plate ASSET ids (`face_plates_for_block`), one pass per face,
    each stitched onto the last pass's output, so its cost is linear in the
    faces. With no plates it runs once, on the sharpest crop of the largest
    face's own track (`media.sharpest_frame_index` picks the frame).
    """
    import graphs
    import h3_timing
    import resolve as R
    from handlers.images import _node_spec

    # ARGUMENTS FIRST, before the model map is read or the file is probed: a
    # bad one is the caller's mistake and should cost nothing to find out
    # about. Same order `render_clip_with_post` puts its conflict check in.
    cuts = H3_FACE_CUTS_DEFAULT if cuts is None else cuts
    if cuts not in graphs.H3_FACE_CUT_MODES:
        raise RuntimeError(
            f"unknown cut detection {cuts!r} — have "
            f"{', '.join(sorted(graphs.H3_FACE_CUT_MODES))}")
    recipe = recipe or graphs.H3_FACE_RECIPE_DEFAULT
    if recipe not in graphs.H3_FACE_RECIPES:
        raise RuntimeError(
            f"unknown H3 face recipe {recipe!r} — have "
            f"{', '.join(graphs.H3_FACE_RECIPES)}")
    ref_recipe = recipe == "reference"
    faces = list(faces or [])[:graphs.H3_FACE_MAX_FACES] if ref_recipe else []

    h3 = R.load_map()[R.TIER]["models"]["minimax-h3"]
    R.refuse_unrunnable("model", "minimax-h3", h3)
    audio = media.has_audio(src)
    need = ["H3FaceTrackCrop", "H3InjectVideoLatent", "H3PerFrameDenoise",
            "H3FaceStitch", "MiniMaxH3ReferenceToVideo"]
    if audio:
        need.append("VRGDG_MiniMaxH3AudioDrive")
    if ref_recipe:
        need += ["ManualSigmas", "LoadImage" if faces else "ImageFromBatch"]
    _require_nodes(*need)
    if ref_recipe:
        have = set(_combo_values("LoraLoaderModelOnly", "lora_name"))
        if have and graphs.H3_FACE_REF_TURBO not in have:
            raise RuntimeError(
                f"the reference face recipe needs {graphs.H3_FACE_REF_TURBO} in "
                f"models/loras — `bash fetch_models.sh h3-image-turbo` fetches it")

    size = h3_face_canvas(canvas)
    px = int(size or 768) ** 2
    if ref_recipe:
        log(f"h3_facefix: reference recipe, canvas {size or 'auto (<=768)'}, "
            f"cuts {cuts}, {len(faces)} face plate(s)"
            + ("" if faces else " — none, so the sharpest crop of the track")
            + f", schedule {graphs.face_restore_sigmas(steps or graphs.H3_FACE_REF_STEPS)}, "
            + ("lip-synced to the clip" if audio else "silent clip — no audio lock"))
    else:
        log(f"h3_facefix: canvas {size or 'auto (<=768)'}, cuts {cuts}, denoise "
            f"{float(denoise if denoise is not None else graphs.H3_FACE_DENOISE):g}, "
            f"{'lip-synced to the clip' if audio else 'silent clip — no audio lock'}")

    # The plates are staged ONCE for the whole job, whatever the windowing.
    plates, staged = [], []
    try:
        for i, aid in enumerate(faces):
            a = sb.asset_by_id(aid)
            if not a or not a.get("b2_key"):
                log(f"h3_facefix: face plate {aid} is gone — that face is skipped")
                continue
            local = f"/tmp/{job['id']}_faceplate{i}{os.path.splitext(a['b2_key'])[1] or '.png'}"
            media.b2_get(a["b2_key"], local)
            try:
                name = _stage_for_comfy(local, f"qamba_h3ref{i}", job["id"])
            finally:
                _rm(local)
            staged.append(name)
            plates.append(name)
        passes = plates or [None]

        def one(inp, outp, tag):
            fps = (media.probe(inp) or {}).get("fps") or 24
            cur, n, grid = to_h3_grid(inp, f"{outp}.grid.mp4", fps=fps)
            padded = cur is not inp
            final = f"{outp}.full.mp4" if padded else outp
            if padded:
                log(f"h3_facefix: {n} frames padded to {grid} (H3's grid) and cut back after")
            made = [cur] if padded else []
            try:
                for i, plate in enumerate(passes):
                    last = i == len(passes) - 1
                    out_i = final if last else f"{outp}.face{i}.mp4"
                    name = _stage_for_comfy(
                        cur, "qamba_h3face",
                        job["id"] + tag + (f"_{i}" if len(passes) > 1 else ""))
                    try:
                        kw = {}
                        if denoise is not None and not ref_recipe:
                            kw["denoise"] = float(denoise)
                        if steps:
                            kw["steps"] = int(steps)
                        if crop_factor is not None:
                            kw["crop_factor"] = float(crop_factor)
                        if ref_recipe:
                            kw["recipe"] = "reference"
                            if turbo_strength is not None:
                                kw["turbo_strength"] = float(turbo_strength)
                            if plate:
                                kw["reference_image"] = plate
                            else:
                                kw["reference_frame"] = media.sharpest_frame_index(cur)
                        outputs = _run_graph(job, graphs.h3_facefix_graph(
                            h3, name, seed=int(seed) + i, canvas=size,
                            detector=detector, cut_detection=cuts,
                            has_audio=media.has_audio(cur),
                            track_spec=_node_spec("H3FaceTrackCrop"),
                            stitch_spec=_node_spec("H3FaceStitch"),
                            denoise_spec=_node_spec("H3PerFrameDenoise"),
                            ref_spec=_node_spec("MiniMaxH3ReferenceToVideo"), **kw))
                        _comfy_out(job, outputs, out_i, cap_h)
                    finally:
                        _unstage(name)
                    made.append(out_i)
                    if cur is not inp:
                        _rm(cur)     # the previous face's pass (or the padded input) is spent
                    cur = out_i
                if padded:
                    cut_to_frames(final, outp, n, fps=fps)
                    _rm(final)
                return outp
            except Exception:
                for p in made:
                    if p != outp:
                        _rm(p)
                raise

        return _windowed(job, src, dst, one, out_px_per_frame=px,
                         budget=h3_timing.MAX_FRAMES * px, label="h3_facefix",
                         overlap=window_overlap)
    finally:
        for name in staged:
            _unstage(name)


#: The largest pixel area the LMS pass renders at by default: H3's own native
#: 1280x736 is 0.94 MP, and a conform that grew a small clip past the model's
#: training range would be an upscale wearing a restore's name.
LMS_MAX_MP = 0.92
LMS_MIN_MP = 0.258


def lms_target_mp(src_w, src_h, target_mp=None):
    """The pixel area the LMS pass renders at.

    None/"native" keeps the clip's own area (capped at LMS_MAX_MP, floored at
    the adapter's smallest training bucket) — the pass is a detail pass, and
    conforming a 1280x704 take down to the author's 0.59 MP only for the body
    render to scale it back up would throw away exactly what it adds.
    A number is taken as given (the A/B runs the author's 0.59 beside native).
    """
    if target_mp not in (None, "", "native"):
        mp = float(target_mp)
        if not (0.1 <= mp <= 2.0):
            raise RuntimeError(f"LMS target {mp} MP is outside 0.1..2.0")
        return mp
    native = int(src_w) * int(src_h) / 1_000_000.0
    return max(LMS_MIN_MP, min(LMS_MAX_MP, native))


def lms_frames(duration_ms, fps=24):
    """(content frames at 24 fps, frames rendered on H3's 17n+5 grid).

    ai-toolkit snaps DOWN; a post pass may not shorten a clip, so this snaps
    UP and the pass's extra frames are cut off afterwards (the source's last
    frame is cloned to fill them, which is what the guide then pins)."""
    import h3_timing
    n = max(1, int(round(float(duration_ms) / 1000.0 * fps)))
    return n, h3_timing.pad17(n)


def apply_lms(job, src, dst, *, strength=None, seed=42, target_mp=None,
              steps=None, cap_h=None, window_overlap=None):
    """LMS — A Little More Sharpness as a second pass over one clip (COSTU-24).

    The adapter was trained (ai-toolkit, ref2va) to re-render a video it is
    shown as H3 keyframe guides, and that is what this does — see
    `graphs.lms_sharpen_graph`. It is a GENERATIVE pass: the picture is
    re-decided at full denoise under the guides, so identity and timing are
    held by the guides rather than copied, and the author's own card warns it
    "can do more than sharpen" at higher strength (it descends from an
    anime2real adapter). The A/B is what sets the default; nothing applies it
    unasked.

    `strength` 0 is the control arm: the identical guide re-render with only
    the turbo adapter, so an A/B isolates the LMS adapter from the re-render.

    100 of the adapter's 516 tensors (its adaln_proj) are 8-wide against H3's
    2688-wide layer and are skipped by ComfyUI's loader — ~50 `ERROR lora`
    lines per render are EXPECTED and are not a failure (the catalog marks it
    partial, the same signature as any table-layout H3 adapter).
    """
    import graphs
    import h3_timing
    import resolve as R

    strength = graphs.LMS_STRENGTH if strength is None else float(strength)
    if not (0.0 <= strength <= 2.0):
        raise RuntimeError(f"LMS strength {strength} is outside 0..2")
    h3 = R.load_map()[R.TIER]["models"]["minimax-h3"]
    R.refuse_unrunnable("model", "minimax-h3", h3)
    _require_nodes("MiniMaxH3AddGuide", "MiniMaxH3SigmaShift",
                   "EmptyMiniMaxH3LatentAV", "LTXVSeparateAVLatent", "LoadVideo")
    have = set(_combo_values("LoraLoaderModelOnly", "lora_name"))
    need = [graphs.LMS_TURBO_LORA] + ([graphs.LMS_LORA] if strength > 0 else [])
    missing = [f for f in need if have and f not in have]
    if missing:
        raise RuntimeError(
            f"LMS pass needs {missing} in models/loras — `bash fetch_models.sh "
            f"h3-lms` fetches both (the turbo adapter comes with h3-image-turbo)")

    info = media.probe(src) or {}
    sw, sh = int(info.get("width") or 0), int(info.get("height") or 0)
    if not (sw and sh):
        raise RuntimeError("LMS pass could not read the clip's size")
    mp = lms_target_mp(sw, sh, target_mp)
    w, h = graphs.lms_conform_size(sw, sh, mp)
    px = w * h
    log(f"lms: {sw}x{sh} -> {w}x{h} ({mp:.3f} MP), strength {strength:g}, "
        f"{int(steps or graphs.LMS_STEPS)} steps, seed {int(seed)}")

    def one(inp, outp, tag):
        pi = media.probe(inp) or {}
        n, L = lms_frames(pi.get("duration_ms") or 0)
        conf = f"{outp}.conf.mp4"
        raw = f"{outp}.raw.mp4"
        cut = f"{outp}.cut.mp4"
        try:
            vf = (f"fps=24,scale={w}:{h}:flags=lanczos,setsar=1,"
                  f"tpad=stop_mode=clone:stop={max(0, L - n)}")
            media.run_ff(["-i", inp, "-vf", vf, "-frames:v", str(L), "-an",
                          "-c:v", "libx264", "-crf", "12", "-preset", "veryfast",
                          "-pix_fmt", "yuv420p", conf], "lms-conform")
            name = _stage_for_comfy(conf, "qamba_lms", job["id"] + tag)
            try:
                outputs = _run_graph(job, graphs.lms_sharpen_graph(
                    h3, name, width=w, height=h, length=L, strength=strength,
                    seed=int(seed), steps=int(steps or graphs.LMS_STEPS)))
                _comfy_out(job, outputs, raw, cap_h)
            finally:
                _unstage(name)
            # the grid padding comes off: a post pass may not change a length
            media.run_ff(["-i", raw, "-frames:v", str(n), "-an", "-c:v",
                          "libx264", "-crf", "12", "-preset", "veryfast",
                          "-pix_fmt", "yuv420p", cut], "lms-trim")
            if media.has_audio(inp):
                media.replace_audio(cut, inp, outp)
            else:
                os.replace(cut, outp)
            return outp
        finally:
            for p in (conf, raw, cut):
                _rm(p)

    return _windowed(job, src, dst, one, out_px_per_frame=px,
                     budget=h3_timing.MAX_FRAMES * px, label="lms",
                     overlap=window_overlap)


#: The one grade that is not a ColorMatch node. Its own constant so the two
#: dispatch points and the tests cannot spell it differently.
VCG_METHOD = "vcg"


def _require_vcg():
    """The learned-LUT grade's pack AND its weights, checked before staging.

    The NODES are one question and the CHECKPOINT is another: with the pack
    installed and the engine window's model list vcg never run, `VCGLoadModel`'s combo
    simply does not contain the file, and ComfyUI rejects the prompt with
    `value_not_in_list` — after the clip and the reference are already staged
    and several seconds into the job. Asking the node's own list here is the
    same discipline `_color_match_node` uses for a method.
    """
    import graphs
    _require_nodes(*graphs.VCG_NODES)
    have = _combo_values("VCGLoadModel", "model_name")
    if have and graphs.VCG_CHECKPOINT not in have:
        raise RuntimeError(
            f"the VCG grade needs {graphs.VCG_CHECKPOINT} in ComfyUI's "
            f"checkpoints/ — run `bash the engine window's model list vcg` on the pod (4.1GB)")


def _color_match_node(method):
    """Which ColorMatch class this grade renders on -> node id.

    NEWEST FIRST. `ColorMatch` carries `DEPRECATED = True` upstream and
    `ColorMatchV2` is the same six algorithms on the V3 schema plus
    `reinhard_lab_gpu`; the input NAMES are identical, so preferring V2 is a
    class-name change and nothing else. v1 remains the fallback because a pod
    that has not pulled KJNodes lately has only that one, and this pass
    predates V2 — the grade must not start failing on a box where it worked.

    A METHOD THE INSTALLED NODE DOES NOT OFFER RAISES. Falling back to mkl
    would be the silent downgrade this file keeps naming: the render succeeds,
    the clip is graded by a different transfer than the one the project asked
    for, and nothing anywhere says so — and it would be worse than the usual
    case, because a whole cut grades consistently by construction, so the
    substitution is invisible in the one place you would look for it.

    The check is against the node's OWN combo list rather than a constant,
    because `reinhard_lab_gpu` arrived in a KJNodes release: a pod can have
    ColorMatchV2 and not have that method, and the alternative is a
    `value_not_in_list` rejection after the clip is already staged.
    """
    import graphs
    if method == VCG_METHOD:
        # Not a ColorMatch method at all — it is its own node set and its own
        # graph. Refused by name here so a caller that routed wrongly gets a
        # sentence rather than "ColorMatchV2-only", which would send the reader
        # looking for a KJNodes update that would not help.
        raise RuntimeError(
            f"{VCG_METHOD!r} is not a ColorMatch method — it is the learned "
            f"LUT grade; apply_color_match dispatches it separately")
    if method not in graphs.COLOR_MATCH_METHODS:
        raise RuntimeError(
            f"color_match method {method!r} is not one this studio builds — "
            f"expected one of {', '.join(graphs.COLOR_MATCH_METHODS)}")
    info = comfy.object_info()
    for node in graphs.COLOR_MATCH_NODES:
        if node not in info:
            continue
        legal = _combo_values(node, "method")
        # Empty is "could not read the schema", not "offers nothing" — every
        # method but the new one has been on this node since before it was
        # published, so refusing on an unreadable list would break the grade
        # over a manifest quirk.
        if legal and method not in legal:
            continue
        return node
    if not any(n in info for n in graphs.COLOR_MATCH_NODES):
        raise RuntimeError(
            f"ComfyUI is missing {' and '.join(graphs.COLOR_MATCH_NODES)} — "
            f"install KJNodes on the pod (see the engine window's node-pack install) "
            f"and retry")
    offered = sorted({m for n in graphs.COLOR_MATCH_NODES if n in info
                      for m in _combo_values(n, "method")})
    raise RuntimeError(
        f"color_match method {method!r} needs a node this pod does not have: "
        f"it is ColorMatchV2-only and the installed nodes offer "
        f"{', '.join(offered) or 'nothing readable'}. Update KJNodes on the "
        f"pod, or pick another method.")


def apply_color_match(job, src, dst, *, match_asset_id=None, reference=None,
                      method="mkl", strength=1.0, ref_at_ms=None, cap_h=None):
    """Match this clip's grade to a reference.

    KJNodes' `ColorMatch`, which has been installed on this pod all along —
    the pass was labelled as waiting for VRGDG's ColorMatchToReference and
    never needed it. `ColorMatchV2` supersedes it where the pod has one; see
    `_color_match_node`, which also decides whether `method` can be served.

    The reference is ONE FRAME, because these are global colour-transfer
    algorithms: they fit this clip's distribution to the reference's, and one
    representative frame IS that distribution. `reference` is a local file
    (the caller already has it — a timeline render hands over its reference
    clip); `match_asset_id` fetches one from the registry.

    It RAISES with no reference rather than copying the file through. A pass
    that silently does nothing is the exact failure the standalone job had —
    it wrote "skipped" into an asset's meta nobody reads and reported success.
    """
    import graphs
    # Both engines check what they need BEFORE anything is fetched or staged:
    # a grade that fails after the reference has been pulled has spent the
    # download and left a staged file for the sweep.
    if method == VCG_METHOD:
        _require_vcg()
        node = None
    else:
        node = _color_match_node(method)
    tmp = None
    name = ref_name = None
    try:
        if reference is None:
            if not match_asset_id:
                raise RuntimeError(
                    "color_match needs a reference — pass params "
                    "{'color_match': {'match_asset_id': '<asset>'}} or give the "
                    "render a reference clip")
            row = sb.get(f"assets?id=eq.{match_asset_id}&select=b2_key,kind")[0]
            tmp = f"/tmp/{job['id']}_cmref{os.path.splitext(row['b2_key'])[1] or '.mp4'}"
            media.b2_get(row["b2_key"], tmp)
            reference = tmp
        # A still is its own reference frame; a video is sampled at its middle
        # (or `ref_at_ms`), because frame 0 of a shot is routinely a fade.
        if os.path.splitext(reference)[1].lower() in (".png", ".jpg", ".jpeg", ".webp"):
            ref_png = reference
        else:
            ref_png = f"/tmp/{job['id']}_cmref.png"
            at = ref_at_ms
            if at is None:
                dur = (media.probe(reference) or {}).get("duration_ms") or 0
                at = int(dur // 2)
            media.extract_frame(reference, ref_png, at_ms=at)
            tmp = tmp or ref_png
        # Both through the one stager, so both are on the one cleanup below.
        ref_name = _stage_for_comfy(ref_png, "qamba_cmref", job["id"])
        name = _stage_for_comfy(src, "qamba_cm", job["id"])
        if method == VCG_METHOD:
            log(f"color_match: VCG learned LUT @ {float(strength):.2f}")
            graph = graphs.vcg_grade_graph(name, ref_name,
                                           strength=float(strength))
        else:
            log(f"color_match: {node} · {method} @ {float(strength):.2f}")
            graph = graphs.color_match_graph(name, ref_name, method=method,
                                             strength=float(strength), node=node)
        outputs = _run_graph(job, graph)
        return _comfy_out(job, outputs, dst, cap_h)
    finally:
        _rm(tmp)
        _unstage(name)
        _unstage(ref_name)


#: A `fit` refine never enlarges past this, for `apply_upscale`'s reason: the
#: pass RESTORES detail at a size, it does not invent a picture four times
#: bigger than the one it was given, and LTX's own learned upsampler tops out
#: at 2x so there is no recipe above it either.
REFINE_MAX_SCALE = 2.0
#: Below this much enlarge there is nothing to gain from a resample, so `fit`
#: falls back to refining at native size and the ImageScale node is not built
#: at all. 1.02 is the 704 -> 720 case, which is every H3 take on a 720p
#: timeline: a 2% stretch through lanczos costs a generation and buys nothing.
REFINE_MIN_SCALE = 1.06


def refine_target(src_w, src_h, frame_w, frame_h, *, step=32, cap_h=1080):
    """The frame a `fit` refine samples at -> (w, h), or None for "native".

    THE POINT OF THE MODE. A refine at 2x lands at 2560x1408 for a 1280x704
    take, `transcode_chain` immediately caps every chain intermediate at 1080
    tall, and the body render then fits to the timeline — so the extra pixels
    were resampled away twice before anything read them. Sampling AT the frame
    the cut delivers is the same generation cost spent where it survives.
    This is the arithmetic twin of the fit-scale `render_clip_with_post`
    already computes for the SeedVR2 restore; they are the same decision.

    Aspect comes from the SOURCE and not from the timeline: the body render
    letterboxes into the timeline's frame, so matching the timeline's shape
    here would distort the picture and then pad the distortion.

    UNIFORM SCALE, AND THEN THE GRID PAIR CLOSEST TO THE SOURCE'S SHAPE —
    never a per-axis fit, which squashes a differently-shaped source
    (`resolve.cap_dims_to_source`'s rule). Flooring EACH axis onto the grid is
    the same mistake one step in and it is not academic: a 640x360 take fitted
    to a 1080-wide frame floors to 1056x576, which is 1.83 against 16:9's 1.78
    — a 3% horizontal stretch, baked in by `ImageScale` (crop disabled scales
    to exactly w x h) and then carried through the body render, whose own fit
    reads the STRETCHED frame's aspect. Caught by a test, not by review.
    So the nine grid pairs within a step of the ideal are scored on aspect and
    the closest wins, ties going to whichever is nearest the ideal AREA. A step
    either side of the box is accepted where it buys shape: those pixels cost
    one resample on the way out, where a stretch cannot be undone at all.
    Measured over ten real take/timeline pairings, worst-case aspect error:
    5.47% flooring each axis, 3.13% over the four pairs above the ideal, 0.74%
    over the nine. Widening further buys nothing and starts drifting past the
    2x cap.
    """
    src_w, src_h = int(src_w or 0), int(src_h or 0)
    if src_w <= 0 or src_h <= 0:
        return None                       # unknown source: never invent a size
    box_w, box_h = int(frame_w or 0), min(int(cap_h), int(frame_h or 0))
    if box_w <= 0 or box_h <= 0:
        return None
    scale = min(box_w / src_w, box_h / src_h, REFINE_MAX_SCALE)
    if scale < REFINE_MIN_SCALE:
        return None
    aspect = src_w / src_h
    ideal_w, ideal_h = src_w * scale, src_h * scale

    def grid(v):
        lo = int(v) // step * step
        return {max(step, lo + i * step) for i in (-1, 0, 1)}

    best = None
    for w in grid(ideal_w):
        for h in grid(ideal_h):
            # Never a DOWNSCALE. The whole mode exists to sample at a bigger
            # frame; a candidate under the source throws detail away before the
            # model sees it, which is worse than not resizing at all.
            if w < src_w or h < src_h:
                continue
            key = (round(abs(w / h - aspect) / aspect, 4),
                   abs(w * h - ideal_w * ideal_h))
            if best is None or key < best[0]:
                best = (key, (w, h))
    return best[1] if best else None


def apply_ltx_refine(job, src, dst, *, seed=0, upscale=False, target=None,
                     fit_frame=None, sigmas=None, video_cfg=None, prompt="",
                     negative="", src_fps=24, cap_h=None, window_overlap=None):
    """LTX 2.5 as a video-to-video refiner.

    A GENERATIVE pass, unlike `apply_upscale` — it runs the footage back
    through a 22B diffusion model, so it re-decides detail and moves the look.
    It costs no installs at all: every node and every weight, the x2 latent
    upsampler included, is already on this pod because LTX 2.5's ordinary
    render is already a two-pass upsample-and-refine.

    Two things this owns that the graph cannot:

    THE FRAME GRID. LTX is 8n+1 (`frame_base`/`frame_rem` on the entry). What
    is sampled is padded UP to the grid by holding its last frame and the
    padding is cut off the result, so the pass cannot change how long a clip
    is — which would desynchronise it from the timeline that scheduled it.
    That happens per WINDOW rather than per clip, and it has to: the grid is a
    property of what the sampler is handed, so a clip padded whole and then
    split leaves every window but the last off the grid, and the trim back
    would cut each window to the whole clip's length.

    THE AUDIO TRACK MUST EXIST. LTX samples a concatenated audio+video latent,
    so LTXVAudioVAEEncode needs something to encode; a silent window gets a
    silent track added first. The refined audio is then discarded and the
    source's own is what lands (see the graph builder, and `_windowed`).

    WHY THE REAL AUDIO AND NOT AN EMPTY LATENT. iiTzMYUNG's workflow (civitai
    2910804) feeds `LTXVEmptyLatentAudio` here instead — a silent placeholder
    "just to give the joint AV sampler the shape it expects" — which would
    save the pad above. It is not taken: the sampler denoises the PACKED
    latent and a joint AV model attends across both halves, so an empty audio
    half is a conditioning signal that disagrees with the picture, at a sigma
    range chosen on the assumption that everything in the latent is already
    nearly right. Encoding the take's own soundtrack costs one VAE pass and
    tells the truth. Both discard the refined audio; only the conditioning
    differs, and neither has been A/B'd.

    `video_cfg` ABOVE 1.0 ROUGHLY DOUBLES THE COST PER STEP, and the reason is
    worth knowing before reaching for it. `Guider_LTXAVDualCFG` collapses to
    single-CFG while the two scales are equal, and at 1.0 ComfyUI skips the
    uncond pass entirely — which is why the LTX rows declare no negative
    prompt. Raising this one alone makes the scales DISAGREE: a real uncond
    pass runs, the negative prompt starts doing something, and the sampler
    holds harder to what it was given. The workflow's author runs 1.5 for
    exactly that, and warns that past a point more cfg buys contrast and
    artifacts rather than detail. Unmeasured here.
    """
    import resolve as R
    import graphs
    lx = R.load_map()[R.TIER]["models"]["ltx-25"]
    R.refuse_unrunnable("model", "ltx-25", lx)

    info = media.probe(src) or {}
    fps = float(info.get("fps") or src_fps or 24)
    base = int(lx.get("frame_base", 8))
    rem = int(lx.get("frame_rem", 1))

    # THE OUTPUT FRAME IS DECIDED ONCE, here, because three separate things
    # read it: which nodes have to exist, whether the decode tiles, and the
    # VRAM budget `_windowed` splits against. Deriving it three times is how
    # two of them end up disagreeing on a render that has already started.
    if upscale and target:
        raise RuntimeError("ltx_refine: upscale and target are alternatives, "
                           "not a stack — pick one")
    src_w = int(info.get("width") or 1280)
    src_h = int(info.get("height") or 720)

    # THE `fit` TARGET IS RESOLVED HERE, because this is where the model's own
    # grid is. `refine_target` cannot know it — its caller in the render is a
    # timeline, not a model_map entry — and defaulting it was measured wrong:
    # LTX 2.5's `dim_step` is 64, the default is 32, so a 1280x704 take fitted
    # to 1080p came out 1920x1056, the GRAPH's defensive snap rounded it to
    # 1920x1024, and the delivered frame was a 3.1% vertical squash. Exactly
    # the stretch `refine_target`'s own aspect search exists to prevent,
    # reintroduced one layer down because two functions disagreed about the
    # grid. Found by rendering it, not by review — the log line even printed
    # the pre-snap number, so the journal agreed with the wrong answer.
    step = int(lx.get("dim_step") or 32)
    if fit_frame and target is None and not upscale:
        target = refine_target(src_w, src_h, fit_frame[0], fit_frame[1], step=step)

    out_w, out_h = ((int(target[0]), int(target[1])) if target else
                    (src_w * 2, src_h * 2) if upscale else (src_w, src_h))
    tile = out_w * out_h >= graphs.LTX_REFINE_TILE_PX

    need = ["LTXVConcatAVLatent", "LTXVAudioVAEEncode"]
    need += ["LTXVLatentUpsampler"] if upscale else []
    need += ["ImageScale"] if target else []
    need += ["VAEDecodeTiled"] if tile else []
    _require_nodes(*need)
    if target:
        # The number the graph will use, so the journal and the file agree.
        log(f"ltx_refine: sampling at {out_w}x{out_h} (source {src_w}x{src_h}, "
            f"grid {step})")

    def one(inp, outp, tag):
        got = media.probe(inp) or {}
        frames = int(got.get("frames")
                     or round((got.get("duration_ms") or 0) / 1000.0 * fps))
        # Round UP to the grid, never down: trimming real frames off the pass
        # would lose content, where padding is thrown away afterwards.
        need = frames
        if frames > rem and (frames - rem) % base:
            need = rem + ((frames - rem) // base + 1) * base
        pad = need - frames
        staged, tmps, name = inp, [], None
        try:
            if pad > 0 or not media.has_audio(inp):
                padded = outp + ".ltxin.mp4"
                args = ["-i", inp]
                if not media.has_audio(inp):
                    args += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                             "-shortest"]
                if pad > 0:
                    args += ["-vf",
                             f"tpad=stop_mode=clone:stop_duration={pad / fps:.6f}"]
                args += ["-c:v", "libx264", "-crf", "16", "-preset", "veryfast",
                         "-pix_fmt", "yuv420p", "-c:a", "aac"]
                media.run_ff(args + [padded], "ltx_refine pad")
                tmps.append(padded)
                staged = padded

            name = _stage_for_comfy(staged, "qamba_ltxref", job["id"] + tag)
            kw = {} if video_cfg is None else {"video_cfg": float(video_cfg)}
            outputs = _run_graph(job, graphs.ltx_refine_graph(
                lx, name, seed=int(seed), upscale=bool(upscale), target=target,
                sigmas=sigmas, tile=tile,
                prompt=prompt, negative=negative, fps=fps, **kw))
            if pad <= 0:
                return _comfy_out(job, outputs, outp, cap_h)
            body = outp + ".ltxout.mp4"
            _comfy_out(job, outputs, body, cap_h)
            tmps.append(body)
            media.run_ff(["-i", body, "-frames:v", str(frames),
                          "-c:v", "libx264", "-crf", "16", "-preset", "veryfast",
                          "-c:a", "copy", outp], "ltx_refine trim")
            return outp
        finally:
            for t in tmps:
                _rm(t)
            if name:
                _unstage(name)

    # Same budget as the restore, and deliberately not a second number. LTX's
    # profile is nothing like SeedVR2's — a 22B DiT over a compressed latent
    # rather than a 3B one over the pixels — but it is at least as hungry per
    # frame, so a cap measured on the restore is conservative here rather than
    # generous. The budget is against the OUTPUT frame, so a `fit` refine that
    # lands under 2x is legitimately cheaper than the fixed upsample and gets
    # correspondingly longer windows.
    return _windowed(job, src, dst, one, out_px_per_frame=out_w * out_h,
                     label="ltx_refine", overlap=window_overlap)


#: How grain's STRENGTH maps onto ffmpeg's `noise` strengths. The pass used to
#: be `noise=alls=S:allf=t+u` — UNIFORM noise at one strength on the luma AND
#: both chroma planes, which reads as a flat digital fizz with colour speckle
#: of the same size as the brightness grain. Film grain is neither: its
#: amplitude is roughly Gaussian, and the brightness component dominates the
#: colour one (research/maestro2/finishing.md §3.10 records the reference
#: studio's recipe as Gaussian and luma-led; this is our own ffmpeg version of
#: that idea, not a port of its code).
#:
#: THE STORED OP KEEPS ITS MEANING: `grain: true` still means "the default
#: grain", and the default's LUMA energy is held where it was. Measured on a
#: flat mid-grey 256x256 frame (12 frames, 2026-09-25, ffmpeg 8.1): the old
#: `alls=8:allf=t+u` put a standard deviation of 2.24 code values on Y (2.32 on
#: U/V); ffmpeg's gaussian noise truncates to integers, so a luma strength of 4
#: measured 1.94 and 5 measured 2.51 — 5 is the nearer step, hence the 0.6.
#: Chroma at half the luma strength (rounded up) measured 1.37 at the default,
#: i.e. about 55% of the luma grain where the old filter had it at 104%. That
#: ratio is a design choice, not a measurement of film.
GRAIN_LUMA_PER_STRENGTH = 0.6


def grain_filter(strength=8):
    """-> the ffmpeg filter chain for a grain `strength` (the chain's default is
    8). Gaussian (`t` without `u`), temporal, luma-led; 0 is no grain."""
    s = max(0.0, float(strength or 0))
    luma = int(round(s * GRAIN_LUMA_PER_STRENGTH))
    chroma = (luma + 1) // 2 if luma else 0
    return (f"noise=c0s={luma}:c0f=t:c1s={chroma}:c1f=t:c2s={chroma}:c2f=t,"
            f"format=yuv420p")


def apply_grain(job, src, dst, *, strength=8):
    """De-AI texture via ffmpeg's temporal noise — no models, works on any pod.
    Gaussian and luma-led since 2026-09-25; see `grain_filter`."""
    vf = grain_filter(strength)
    args = ["-i", src, "-vf", vf,
            "-c:v", "libx264", "-crf", "18", "-preset", "veryfast",
            "-movflags", "+faststart"]
    args += (["-c:a", "copy"] if media.has_audio(src) else ["-an"])
    cancel = (lambda: sb.cancel_requested(job["id"])) if job else None
    media.run_ff(args + [dst], "grain", cancel_check=cancel)
    return dst


#: op id -> applier. post_chain.py owns the order and the staging; this owns
#: what each one actually does.
#: Open-H3-Regenerate-2K-IC (NVIDIA SANA, 2026-11): NVIDIA's own Diffusers
#: pipeline in its own venv, run as a subprocess — the model is an in-context
#: LoRA on H3's Ref2VA transformer that regenerates a 768P draft at 1080P, 2K
#: or 4K while keeping its faces, lip sync and lettering.
REGEN_ROOT = os.environ.get("REGEN2K_ROOT", "/data/models/open-h3-regen-2k-ic")
REGEN_PYTHON = os.environ.get("REGEN2K_PYTHON", "/data/venvs/regen2k/bin/python")
#: The model regenerates exactly 124 frames at 24 fps and refuses a draft with
#: fewer than 113 real ones (read off its config.json and media.read_draft).
REGEN_FRAMES = 124
REGEN_MIN_FRAMES = 113


def regen_resolution(cap_h):
    """The output size to ask for: the smallest the delivery keeps all of.
    A 1080 timeline gets 1080P — asking for 4K there regenerates pixels the
    body render then throws away."""
    h = int(cap_h or 1080)
    return "1080p" if h <= 1080 else "2k" if h <= 1440 else "4k"


def regen_windows(n):
    """[(start, length, keep_from)] covering `n` frames at 24 fps.

    Full 124-frame windows end to end; a tail too short to stand alone
    (< REGEN_MIN_FRAMES) is re-taken as the LAST 124 frames and only its new
    frames are kept, so every window the model sees is one it accepts. A clip
    shorter than the minimum is padded (clone the last frame) and trimmed back.
    Pure."""
    n = int(n)
    if n <= REGEN_FRAMES:
        return [(0, n, 0)]
    out, start = [], 0
    while start < n:
        left = n - start
        if left >= REGEN_FRAMES:
            out.append((start, REGEN_FRAMES, 0))
            start += REGEN_FRAMES
        elif left >= REGEN_MIN_FRAMES:
            out.append((start, left, 0))
            start = n
        else:
            out.append((n - REGEN_FRAMES, REGEN_FRAMES, REGEN_FRAMES - left))
            start = n
    return out


def _free_comfy_vram():
    """The regenerate loads H3's 33B transformer and 32B text encoder outside
    ComfyUI, so ComfyUI's resident models have to go first. `free_memory`
    never raises: a ComfyUI that is down holds nothing."""
    comfy.free_memory(unload_models=True)


def apply_h3_regen(job, src, dst, *, cap_h=None, resolution=None, sampler="up3",
                   sharp=None, seed=0, caption=""):
    """Regenerate a clip at 1080P / 2K / 4K with Open-H3-Regenerate-2K-IC.

    GENERATIVE, at full context: the draft rides as H3's reference video and an
    IC LoRA writes the high-resolution version of the same clip, so faces, lip
    sync and lettering hold where an upscaler would only sharpen. Each 124-frame
    window is regenerated on its own; a clip longer than one window can show a
    seam where two meet. Keeps the original soundtrack."""
    import subprocess
    res = resolution or regen_resolution(cap_h)
    if res not in ("1080p", "2k", "4k"):
        raise RuntimeError(f"h3_regen resolution {res!r} is not 1080p, 2k or 4k")
    if not (os.path.isdir(REGEN_ROOT) and os.path.exists(REGEN_PYTHON)):
        raise RuntimeError(
            f"Open-H3-Regenerate-2K is not installed on this box (expected "
            f"{REGEN_ROOT} and {REGEN_PYTHON}) — run infra/install_regen2k.sh")
    info = media.probe(src) or {}
    n = max(1, int(round((info.get("duration_ms") or 0) / 1000.0 * 24)))
    work = f"{dst}.regen"
    os.makedirs(work, exist_ok=True)
    try:
        conf = os.path.join(work, "src24.mp4")
        media.run_ff(["-i", src, "-vf", "fps=24", "-an", "-c:v", "libx264",
                      "-crf", "12", "-preset", "veryfast", "-pix_fmt", "yuv420p", conf],
                     "regen-conform")
        jobs, parts = [], []
        for i, (start, length, keep_from) in enumerate(regen_windows(n)):
            win = os.path.join(work, f"in{i}.mp4")
            pad = max(0, REGEN_MIN_FRAMES - length)
            vf = f"select=between(n\\,{start}\\,{start + length - 1}),setpts=N/24/TB"
            if pad:
                vf += f",tpad=stop_mode=clone:stop={pad}"
            media.run_ff(["-i", conf, "-vf", vf, "-frames:v", str(length + pad),
                          "-an", "-c:v", "libx264", "-crf", "10", "-preset", "veryfast",
                          "-pix_fmt", "yuv420p", win], "regen-window")
            out = os.path.join(work, f"out{i}.mp4")
            jobs.append({"input": win, "output": out, "caption": caption or ""})
            parts.append((out, keep_from, length))
        jl = os.path.join(work, "jobs.jsonl")
        with open(jl, "w") as f:
            f.write("\n".join(json.dumps(j) for j in jobs) + "\n")
        # It loads ~76 GB before sampling, so nothing else may hold the card:
        # ComfyUI's resident models go, and so do the voice services — the
        # gpu lane parks them before every job, but a 16 GB Breeze + Qwen pair
        # left up was measured to OOM this pass at 1080p (2026-11-22).
        _free_comfy_vram()
        try:
            import voice_engines
            voice_engines.park_all(log=log)
        except Exception as e:  # noqa: BLE001 — parking is a courtesy, not a gate
            log(f"h3_regen: could not park the voice engines ({e})")
        env = {**os.environ, "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True"}
        cmd = [REGEN_PYTHON, "infer.py", "--weights", REGEN_ROOT, "--jobs", jl,
               "--resolution", res, "--sampler", sampler, "--seed", str(int(seed)),
               "--attention", "native"]
        if sharp is not None:
            cmd += ["--sharp", str(float(sharp))]
        log(f"h3_regen: {n} frames in {len(jobs)} window(s) -> {res}")
        t0 = time.time()
        r = subprocess.run(cmd, cwd=os.path.join(REGEN_ROOT, "infer"), env=env,
                           capture_output=True, text=True, timeout=7200)
        if r.returncode != 0:
            raise RuntimeError(f"Open-H3-Regenerate-2K failed: {(r.stderr or r.stdout)[-600:]}")
        log(f"h3_regen: regenerated in {time.time() - t0:.0f}s")
        cut = []
        for i, (out, keep_from, length) in enumerate(parts):
            c = os.path.join(work, f"cut{i}.mp4")
            media.run_ff(["-i", out, "-vf",
                          f"select=between(n\\,{keep_from}\\,{length - 1}),setpts=N/24/TB",
                          "-an", "-c:v", "libx264", "-crf", "12", "-preset", "veryfast",
                          "-pix_fmt", "yuv420p", c], "regen-trim")
            cut.append(c)
        lst = os.path.join(work, "list.txt")
        with open(lst, "w") as f:
            f.write("".join(f"file '{c}'\n" for c in cut))
        joined = os.path.join(work, "joined.mp4")
        media.run_ff(["-f", "concat", "-safe", "0", "-i", lst, "-frames:v", str(n),
                      "-c", "copy", joined], "regen-join")
        if media.has_audio(src):
            media.replace_audio(joined, src, dst)
        else:
            os.replace(joined, dst)
        return dst
    finally:
        import shutil
        shutil.rmtree(work, ignore_errors=True)


APPLIERS = {
    "h3_regen": apply_h3_regen,
    "upscale": apply_upscale,
    "ltx_refine": apply_ltx_refine,
    "interpolate": apply_interpolate,
    "facefix": apply_facefix,
    "h3_facefix": apply_h3_facefix,
    "lms": apply_lms,
    "color_match": apply_color_match,
    "grain": apply_grain,
}


def apply_chain(job, src, dst, ops, *, src_fps=24, params=None, tag="post",
                cap_h=None):
    """Run `ops` in order, src -> dst, through one temp file per hop.

    Returns dst when anything ran and src when the op list was empty, so a
    caller can hand the result straight on without branching. A failing pass
    RAISES: the user asked for it, and a master that quietly came back without
    the upscale it was rendered for is worse than an error naming the pack that
    is missing.
    """
    if not ops:
        return src
    params = params or {}
    cur, made = src, []
    try:
        for i, op in enumerate(ops):
            out = dst if i == len(ops) - 1 else f"{dst}.{tag}{i}.mp4"
            kwargs = dict(params.get(op) or {})
            if op == "interpolate":
                kwargs.setdefault("src_fps", src_fps)
            # Only the ComfyUI passes: `grain` is ffmpeg-only, writes no chain
            # intermediate and takes no such argument, so injecting it there is
            # a TypeError at render time. `GPU_OPS` is exactly "drives
            # ComfyUI", which is exactly the set that goes through _comfy_out.
            if cap_h and op in post_chain.GPU_OPS:
                kwargs.setdefault("cap_h", cap_h)
            log(f"post chain: {op}")
            made.append(out)
            APPLIERS[op](job, cur, out, **kwargs)
            if cur is not src:
                _rm(cur)     # the hop before this one is spent
            cur = out
        return dst
    except Exception:
        for p in made:
            _rm(p)           # never leave a half-written hop looking like a result
        raise


# ------------------------------------------------------- standalone jobs ----
def _standalone_cap_h(payload):
    """An explicit delivery height for standalone passes, like a timeline's.

    Preserve the existing 1080 default when omitted. An upscale requested by
    an external caller must not silently lose its extra pixels at the next hop.
    """
    value = payload.get("cap_h")
    if value is None:
        return None
    if type(value) is not int or not 320 <= value <= 4320:
        raise ValueError("cap_h must be an integer between 320 and 4320")
    return value


def handle_post_upscale(job):
    payload = job.get("payload") or {}
    cap_h = _standalone_cap_h(payload)
    asset, local = _load_source(job)
    out = f"/tmp/{job['id']}_up.mp4"
    apply_upscale(job, local, out, scale=payload.get("scale", 2),
                  model=payload.get("model"), cap_h=cap_h,
                  window_overlap=payload.get("window_overlap"))
    _finish(job, asset, out, "upscale")
    for p in (local, out):
        _rm(p)


def handle_post_interpolate(job):
    asset, local = _load_source(job)
    mult = (job.get("payload") or {}).get("multiplier", 2)
    out = f"/tmp/{job['id']}_rife.mp4"
    apply_interpolate(job, local, out, multiplier=mult, src_fps=asset.get("fps") or 24)
    _finish(job, asset, out, "interpolate")
    for p in (local, out):
        _rm(p)


def handle_post_facefix(job):
    asset, local = _load_source(job)
    payload = job.get("payload") or {}
    out = f"/tmp/{job['id']}_face.mp4"
    apply_facefix(job, local, out,
                  seed=int(payload.get("seed") or 0),
                  denoise=float(payload.get("denoise") or 0.4),
                  prompt=payload.get("prompt") or "")
    _finish(job, asset, out, "facefix")
    for p in (local, out):
        _rm(p)


def handle_post_h3_facefix(job):
    """The H3 face refine as a standalone job, on one asset.

    `canvas` is a KEY (graphs.H3_FACE_CANVASES), never a pixel count, for
    `seedvr2_model`'s reason one section up: a stored number is a setting the
    browser had no business knowing, and an unknown key RAISES rather than
    quietly rendering at a size nobody chose.
    """
    asset, local = _load_source(job)
    payload = job.get("payload") or {}
    out = f"/tmp/{job['id']}_h3face.mp4"
    faces = payload.get("faces")
    if payload.get("recipe") == "reference" and faces is None:
        # A block named instead of plates: its staged characters' own face
        # plates, the way the post chain resolves them for a timeline clip.
        faces = face_plates_for_block(payload.get("block_id")
                                      or (asset.get("meta") or {}).get("block_id"))
    apply_h3_facefix(job, local, out,
                     seed=int(payload.get("seed") or 0),
                     denoise=payload.get("denoise"),
                     canvas=payload.get("canvas"),
                     cuts=payload.get("cuts"),
                     window_overlap=payload.get("window_overlap"),
                     recipe=payload.get("recipe"), faces=faces,
                     steps=payload.get("steps"),
                     crop_factor=payload.get("crop_factor"),
                     turbo_strength=payload.get("turbo_strength"))
    _finish(job, asset, out, "h3_facefix")
    for p in (local, out):
        _rm(p)


def handle_post_lms(job):
    """The LMS sharpening pass as a standalone job, on one asset (COSTU-24).

    payload: asset_id, strength (0..2, default the author's 1.0; 0 = the
    control re-render without the adapter), target_mp ("native" default, or a
    number such as the author's 0.59), seed (default 42), steps (default 8).
    """
    asset, local = _load_source(job)
    payload = job.get("payload") or {}
    out = f"/tmp/{job['id']}_lms.mp4"
    apply_lms(job, local, out,
              strength=payload.get("strength"),
              seed=int(payload.get("seed") if payload.get("seed") is not None else 42),
              target_mp=payload.get("target_mp"),
              steps=payload.get("steps"),
              cap_h=_standalone_cap_h(payload),
              window_overlap=payload.get("window_overlap"))
    _finish(job, asset, out, "lms", meta_extra={
        "lms": {"strength": payload.get("strength"),
                "target_mp": payload.get("target_mp") or "native",
                "seed": payload.get("seed") if payload.get("seed") is not None else 42}})
    for p in (local, out):
        _rm(p)


def handle_post_ltx_refine(job):
    """Standalone LTX 2.5 refine of one take — the free-standing twin of the
    `ltx_refine` chain op, same shape as post_upscale."""
    payload = job.get("payload") or {}
    cap_h = _standalone_cap_h(payload)
    asset, local = _load_source(job)
    out = f"/tmp/{job['id']}_ltxref.mp4"
    # `target` arrives as [w, h] over JSON; the graph and the budget both want
    # a pair, and a bare list of the wrong length is a size nobody chose.
    tgt = payload.get("target")
    tgt = (int(tgt[0]), int(tgt[1])) if isinstance(tgt, (list, tuple)) and len(tgt) == 2 else None
    frm = payload.get("fit_frame")
    frm = (int(frm[0]), int(frm[1])) if isinstance(frm, (list, tuple)) and len(frm) == 2 else None
    apply_ltx_refine(job, local, out,
                     seed=int(payload.get("seed") or 0),
                     upscale=bool(payload.get("upscale")),
                     target=tgt, fit_frame=frm,
                     sigmas=payload.get("sigmas"),
                     video_cfg=payload.get("video_cfg"),
                     prompt=payload.get("prompt") or "",
                     negative=payload.get("negative") or "",
                     src_fps=asset.get("fps") or 24, cap_h=cap_h,
                     window_overlap=payload.get("window_overlap"))
    _finish(job, asset, out, "ltx_refine")
    for p in (local, out):
        _rm(p)


def handle_post_grain_color(job):
    """De-AI texture: film grain (+ optional reference color match)."""
    asset, local = _load_source(job)
    payload = job.get("payload") or {}
    out = f"/tmp/{job['id']}_grain.mp4"
    tmps = [local, out]
    # Colour FIRST, grain LAST — the mastering canon's order, and the reason is
    # the same one post_chain.py gives for grain being a `finish` pass: a grade
    # applied over grain re-maps the noise along with the picture.
    if payload.get("match_asset_id"):
        graded = f"/tmp/{job['id']}_cm.mp4"
        apply_color_match(job, local, graded,
                          match_asset_id=payload["match_asset_id"],
                          method=payload.get("match_method") or "mkl",
                          strength=float(payload.get("match_strength") or 1.0))
        tmps.append(graded)
        local = graded
    apply_grain(job, local, out, strength=payload.get("grain") or 8)
    _finish(job, asset, out, "grain_color")
    for p in tmps:
        _rm(p)
