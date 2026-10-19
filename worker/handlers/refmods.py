"""Reference-module jobs (COSTU-25): build one, and stage one for a render.

`refmod_create` is the guided flow's whole server half. It takes a bible entry
and a source set the browser already validated (and validates it AGAIN — a job
row is JSON anyone signed in can write), stages the pictures, runs the pack's
Extract node (which writes the module under ComfyUI's models/refmods) plus an
Inspect->SaveImage preview of the STORED latent (what the DiT will attend to,
not the pictures it came from), uploads the file and the preview, registers
both, and records the module on `bible_entries.doc.refmods`.

The file is the product and the pod's copy is a CACHE: renders stage it from
B2 by its asset (`ensure_file`), so a box that was rebuilt, a module created on
another box, or a file somebody deleted under ComfyUI all heal themselves; and
a module whose ASSET is gone fails the render by name instead of rendering
without it — the silent downgrade this studio keeps naming.

Interrupted creation leaves nothing half-registered: the doc entry and the
asset rows are written only after the file exists and was read back. A cancel
mid-extract leaves at most an orphan file in the cache, which the next create
of the same name overwrites and nothing ever loads (renders load by the names
the doc lists, never by what is on disk).
"""
import os
import shutil
import time

import comfy
import media
import refmods as RM
import resolve as R
import sb
import staging
from status import log

ARCHIVE_SLOT = 90


def refmods_root():
    """ComfyUI's models/refmods — what the pack's `refmods_dir()` resolves to."""
    return os.path.join(R.COMFY_ROOT, "models", "refmods")


def local_file(name):
    """Absolute path of a module in the cache, refusing anything that leaves it
    (`name` rides a doc row and is attacker-adjacent in exactly that sense)."""
    root = os.path.realpath(refmods_root())
    path = os.path.realpath(os.path.join(root, name + ".safetensors"))
    if os.path.commonpath((root, path)) != root:
        raise ValueError(f"reference module name {name!r} leaves models/refmods")
    return path


def ensure_file(module):
    """Make the module's file present in the cache, from B2 if it is not.

    Returns the loader name. Raises — naming the module — when neither the
    cache nor the bucket has it: a render that quietly drops a reference the
    user turned on is indistinguishable from one where it did nothing."""
    name = module.get("name")
    if not name:
        raise ValueError("reference module has no name")
    path = local_file(name)
    if os.path.exists(path) and os.path.getsize(path) > 8:
        return name
    key = module.get("b2_key")
    if module.get("asset_id"):
        a = sb.asset_by_id(module["asset_id"])
        if not a or a.get("deleted_at"):
            raise ValueError(f"reference module '{module.get('label') or name}' was deleted — "
                             f"recreate it or turn it off on the bible entry")
        key = a.get("b2_key") or key
    if not key:
        raise ValueError(f"reference module '{name}' has no stored file")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + f".part{os.getpid()}"
    try:
        media.b2_get(key, tmp)
        RM.read_header(tmp)          # a truncated or foreign file fails HERE, by name
        os.replace(tmp, path)
    except Exception as e:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise ValueError(f"reference module '{name}' could not be fetched: {e}")
    log(f"refmod: staged {name} from B2 ({os.path.getsize(path) // 1024} KB)")
    return name


def block_modules(plan_entries, params=None, project_id=None):
    """The modules a render applies: every staged entry's ACTIVE modules, in
    ref-plan order, capped at the loader's eight. `params.refmods = false`
    turns them off for one render without touching the bible.

    A plan written before entries carried `entry_id` names its people by BASE
    name only; those are matched against the project's characters by that name
    (exact, and a name two rows share is a miss — `match_brief_name`'s rule),
    so an existing storyboard picks up a module without a re-plan."""
    if (params or {}).get("refmods") is False:
        return []
    ids, unnamed = [], []
    for e in plan_entries or []:
        eid = e.get("entry_id")
        if eid:
            if eid not in ids:
                ids.append(eid)
        elif e.get("purpose") == "character" and e.get("label"):
            unnamed.append(e["label"])
    if unnamed and project_id:
        chars = sb.get(f"bible_entries?project_id=eq.{project_id}&kind=eq.character"
                       f"&select=id,name")
        by_base = {}
        for r in chars:
            by_base.setdefault(r["name"].split(" — ")[0].strip().lower(), []).append(r["id"])
        for lab in unnamed:
            hit = by_base.get(lab.strip().lower()) or []
            if len(hit) == 1 and hit[0] not in ids:
                ids.append(hit[0])
    if not ids:
        return []
    rows = {r["id"]: r for r in sb.get(
        f"bible_entries?id=in.({','.join(ids)})&select=id,name,doc")}
    out = []
    for eid in ids:
        row = rows.get(eid)
        for m in RM.active_modules((row or {}).get("doc")):
            out.append({**m, "entry": (row or {}).get("name")})
    return out[:RM.LOADER_SLOTS]


def resolve_arg(modules, node_spec):
    """Stage every module and build resolve()'s `refmods=` argument."""
    if not modules:
        return None
    from handlers import images as I
    if not (I._has_node("MiniMaxH3RefModsLoader") and I._has_node("MiniMaxH3RefModApply")):
        names = ", ".join(sorted({m.get("label") or m.get("name") for m in modules}))
        raise ValueError(f"reference modules are switched on ({names}) but this engine has no "
                         f"node pack to apply them — install ComfyUI-MiniMaxH3Mod, or turn the "
                         f"modules off on the bible entry (params.refmods=false for one render)")
    mods = []
    for m in modules:
        mods.append({"file": ensure_file(m), "strength": float(m.get("strength") or 1.0),
                     "copies": int(m.get("copies") or 1)})
    return {"mods": mods,
            "loader_spec": node_spec("MiniMaxH3RefModsLoader"),
            "apply_spec": node_spec("MiniMaxH3RefModApply")}


def _entry(entry_id):
    rows = sb.get(f"bible_entries?id=eq.{entry_id}&select=id,project_id,kind,name,doc")
    if not rows:
        raise ValueError(f"bible entry {entry_id} not found")
    return rows[0]


def handle_refmod_create(job):
    jid = job["id"]
    p = job.get("payload") or {}
    entry = _entry(p.get("entry_id"))
    project_id = entry["project_id"]
    mode = p.get("mode") or RM.DEFAULT_MODE
    res = int(p.get("ref_resolution") or RM.DEFAULT_RESOLUTION)
    pool = int(p.get("pool") or 16)
    label = str(p.get("name") or entry["name"]).strip()[:80]
    name = RM.loader_name(project_id, label)

    # ---- sources: the browser validated them; a job row is not proof of that --
    ids = [a for a in (p.get("asset_ids") or []) if a][:RM.MAX_SOURCES + 1]
    roles = {r["asset_id"]: r["role"] for r in sb.get(
        f"bible_assets?entry_id=eq.{entry['id']}&select=asset_id,role,slot")}
    if not ids:
        ids = [r["asset_id"] for r in RM.default_sources(entry["kind"], sb.get(
            f"bible_assets?entry_id=eq.{entry['id']}&select=asset_id,role,slot"))]
    by_id = sb.assets_by_ids(ids)
    assets = [by_id[i] for i in ids if i in by_id]
    missing = [i for i in ids if i not in by_id]
    check = RM.validate_sources(assets, project_id=project_id, mode=mode,
                                ref_resolution=res, pool=pool, roles=roles,
                                allow_sheets=bool(p.get("allow_sheets")))
    if missing:
        check["problems"].insert(0, f"{len(missing)} picture(s) no longer exist")
        check["ok"] = False
    if not check["ok"]:
        raise ValueError("reference module refused: " + "; ".join(check["problems"]))
    for w in check["warnings"]:
        log(f"refmod: {w}")

    # ---- the pack must be installed, and its file tree must be writable ------
    from handlers import images as I
    missing_nodes = [n for n in ("MiniMaxH3RefModExtract", "MiniMaxH3RefModInspect")
                     if not I._has_node(n)]
    if missing_nodes:
        raise ValueError("the reference-module node pack is not installed on this "
                         "engine (" + ", ".join(missing_nodes) + ") — "
                         "infra/install_custom_nodes.sh installs it pinned")

    sb.job_progress(jid, 0.05, note=f"staging {len(assets)} picture(s)")
    names = []
    for i, a in enumerate(assets):
        ext = os.path.splitext(a["b2_key"])[1] or ".png"
        nm = f"qamba_refmod_{jid}_{i}{ext}"
        media.b2_get(a["b2_key"], os.path.join(staging.input_dir(), nm))
        names.append(nm)

    entry_h3 = (R.load_map()[R.TIER].get("models") or {}).get("minimax-h3") or {}
    vae = entry_h3.get("vae") or "minimax_h3_video_vae_fp16.safetensors"
    prefix = f"qamba_refmod_{jid}"
    g = RM.extract_graph(
        names, name=RM.slug(label), project_id=project_id, vae=vae, mode=mode,
        concept_type=p.get("concept_type") or ("identity" if entry["kind"] == "character"
                                               else "background"),
        ref_resolution=res, pool=pool, steps=p.get("steps"),
        max_tokens=int(p.get("max_tokens") or RM.MAX_TOKENS),
        description=p.get("description") or f"{entry['name']} ({entry['kind']})",
        preview=p.get("preview", True), filename_prefix=prefix,
        extract_spec=I._node_spec("MiniMaxH3RefModExtract"),
        inspect_spec=I._node_spec("MiniMaxH3RefModInspect"))

    t0 = time.time()
    sb.job_progress(jid, 0.15, note=f"encoding {len(names)} picture(s) · {mode}")
    pid = comfy.submit(g)
    from handlers.legacy import make_tick
    outs = comfy.wait(pid, on_tick=make_tick(job, span=(0.15, 0.85)), timeout=1800)
    secs = round(time.time() - t0, 1)

    path = local_file(name)
    if not os.path.exists(path):
        raise ValueError(f"the extract finished but wrote no module at {name} — "
                         f"check the node pack's save path (models/refmods)")
    hdr = RM.read_header(path)
    info = RM.summarize_header(hdr)
    size = os.path.getsize(path)

    sb.job_progress(jid, 0.9, note="uploading the module")
    key = f"refmods/{project_id}/{RM.slug(label)}_{jid[:8]}.safetensors"
    media.b2_put(path, key, content_type="application/octet-stream")
    asset = sb.register_asset(
        key, "file", project_id=project_id, content_type="application/octet-stream",
        bytes_=size, source_job_id=jid, origin="generated",
        meta={"refmod": {**info, "name": name, "entry_id": entry["id"], "mode": mode}},
        tags=["refmod"])

    preview_id, preview_key = None, None
    if p.get("preview", True):
        from handlers.orbit import _fetch_all
        tmp = f"/tmp/refmod_{jid}"
        os.makedirs(tmp, exist_ok=True)
        frames = _fetch_all(outs, "4", tmp, "frame")
        if frames:
            sheet = _contact_sheet(frames, os.path.join(tmp, "preview.png"))
            preview_key = f"refmods/{project_id}/{RM.slug(label)}_{jid[:8]}_preview.png"
            media.b2_put(sheet, preview_key, content_type="image/png")
            pa = sb.register_asset(
                preview_key, "image", project_id=project_id, content_type="image/png",
                source_job_id=jid, origin="generated",
                meta={"refmod_preview": name, "entry_id": entry["id"],
                      "frames": len(frames)}, tags=["refmod", "preview"])
            preview_id = pa["id"]
        shutil.rmtree(tmp, ignore_errors=True)

    module = {
        "name": name, "label": label, "asset_id": asset["id"], "b2_key": key,
        "mode": mode, "concept_type": info.get("concept_type"),
        "frames": info.get("frames"), "grid": info.get("grid"),
        "tokens": info.get("tokens") or check["tokens"], "bytes": size,
        "sources": [a["id"] for a in assets], "ref_resolution": res,
        "preview_asset_id": preview_id, "preview_key": preview_key,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "job_id": jid, "seconds": secs,
        # OFF until someone turns it on: a module appearing in every render of
        # an episode because it was CREATED is a change nobody asked for.
        "active": bool(p.get("activate")), "strength": 1.0, "copies": 1,
    }
    # Re-read, then write: the doc is shared with every other editor of the
    # entry, and the extract took long enough for one of them to have saved.
    fresh = _entry(entry["id"])
    sb.patch(f"bible_entries?id=eq.{entry['id']}",
             {"doc": RM.merge_module(fresh.get("doc"), module)})
    staging.sweep_job(jid)
    sb.job_done(jid, output_asset_id=asset["id"])
    log(f"JOB DONE refmod_create {name}: {len(assets)} source(s), "
        f"{module['tokens']} tokens, {size // 1024} KB, {secs}s")


def _contact_sheet(frames, dest, cell=256):
    """The decoded frames side by side at one height — what the preview shows."""
    from PIL import Image
    ims = [Image.open(f).convert("RGB") for f in frames]
    scaled = [im.resize((max(1, round(im.width * cell / im.height)), cell)) for im in ims]
    sheet = Image.new("RGB", (sum(s.width for s in scaled) + 4 * (len(scaled) - 1), cell),
                      (16, 18, 24))
    x = 0
    for s in scaled:
        sheet.paste(s, (x, 0))
        x += s.width + 4
    sheet.save(dest)
    return dest
