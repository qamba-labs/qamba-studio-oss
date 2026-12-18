"""H3 reference modules ("refmods") — the pure half (COSTU-25).

A refmod is ONE `.safetensors` file holding a pre-encoded H3 reference latent
(`[1, 24, T, H, W]` for a picture stack) plus a JSON header (`refmod_meta`).
It is built by Luisacaotica/ComfyUI-MiniMaxH3Mod's `MiniMaxH3RefModExtract`
from one or more stills of the same subject — the H3 video VAE's own encode,
no diffusion model involved, NOT a LoRA and not training — and applied at
render time by `MiniMaxH3RefModApply`, which appends the stored latent to the
conditioning's `minimax_refs`: the DiT attends to it through every block
exactly as it would a staged reference picture. So a refmod costs reference
TOKENS, not weights, which is why it composes with PDD, turbo and every
`style_loras` pick by construction (still measured, not assumed — see the
COSTU-25 notes).

Why a studio wants one when it already stages a character's sheet: a sheet is
ONE picture in one slot. A refmod is a STACK of views (face, body, profile)
encoded once and carried in a single file at a token cost the builder chose,
so identity arrives from several angles without spending several of the nine
picture slots — and the file is portable, which a bible row is not.

Everything here is stdlib: the desktop bundles this tree to a Python that has
`requests` and nothing else.
"""
import json
import re
import struct

# The pack's own vocabulary (core.CONCEPT_TYPES at the pinned commit). Stored
# in the file as documentation; it selects no algorithm.
CONCEPT_TYPES = ("generic", "identity", "pose_motion", "clothing", "background", "style")
# User-facing mode -> the node's own combo value. "encode" stores the real VAE
# encode (identity survives, ~0.2-1MB a frame); "training" pools to a small grid
# and refines it by self-reconstruction (tiny, concept-level, loses faces).
MODES = {"full": "encode", "compressed": "training"}
DEFAULT_MODE = "full"
# models/refmods/<SUBFOLDER>/<project8>/<slug> — namespaced so a studio file can
# never collide with (or overwrite) a module someone dropped in by hand.
SUBFOLDER = "qamba"
MAX_SOURCES = 16          # the node's autogrow ceiling for stills
MIN_SHORT_EDGE = 256      # the node refuses to go below this ref_resolution
DEFAULT_RESOLUTION = 1024
MAX_TOKENS = 5120         # the pack's own performance default; also our hard cap
LOADER_SLOTS = 8          # MiniMaxH3RefModsLoader's slot count
H3_SPATIAL = 16           # H3's video VAE downscales 16x spatially
# Roles whose picture is a GRID (a six-view turnaround, a coverage contact
# sheet). Encoded as one reference, H3 is shown a grid with nothing saying so —
# the compiler's "this is a sheet, ignore its grid" sentence is not in play for
# a refmod — so they are excluded by default and allowed only on request.
SHEET_ROLES = ("turnaround", "coverage")
# Role preference for a character's default source set: the face anchor first
# (the reference every other plate derives from), then the body, then views.
CHAR_ROLES = ("face", "full_body", "side", "outfit", "ref")
ENV_ROLES = ("master", "alt_angle", "detail", "atmosphere", "ref")


def slug(name):
    """A filesystem- and loader-safe module name: lowercase, [a-z0-9_-], <=48."""
    s = re.sub(r"[^a-z0-9_-]+", "-", str(name or "").strip().lower()).strip("-_")
    return (s or "refmod")[:48]


def loader_name(project_id, name):
    """The name MiniMaxH3RefModsLoader lists this module under (relative path
    under models/refmods, no extension) — and where Extract writes it."""
    return f"{SUBFOLDER}/{str(project_id or 'shared')[:8]}/{slug(name)}"


def subfolder(project_id):
    return f"{SUBFOLDER}/{str(project_id or 'shared')[:8]}"


def _snap32(v):
    return max(32, int(v) // 32 * 32)


def encode_dims(w, h, ref_resolution=DEFAULT_RESOLUTION):
    """The pixel size the node encodes a still at: short edge DOWN to
    `ref_resolution` (never up), both sides floored to /32 — common.resize_ref."""
    w, h = int(w or 0), int(h or 0)
    if w <= 0 or h <= 0:
        return None
    short = min(w, h)
    scale = min(1.0, float(ref_resolution) / short)
    return _snap32(w * scale), _snap32(h * scale)


def tokens_for(w, h, *, mode=DEFAULT_MODE, ref_resolution=DEFAULT_RESOLUTION, pool=16):
    """Reference tokens one still costs: (latent_h/2) x (latent_w/2) per frame.

    A 1024x1024 still encodes to a 64x64 latent = 1024 tokens (the pack's own
    worked example). Compressed mode pools to `pool` on the long edge with the
    short edge following the aspect, then 2x2 patches."""
    if mode == "compressed":
        if not w or not h:
            return (pool // 2) ** 2
        long_ = max(pool, 2)
        short_ = max(2, round(long_ * min(w, h) / max(w, h) / 2) * 2)
        return (long_ // 2) * (short_ // 2)
    dims = encode_dims(w, h, ref_resolution)
    if not dims:
        return 0
    lw, lh = dims[0] // H3_SPATIAL, dims[1] // H3_SPATIAL
    return max(1, lw // 2) * max(1, lh // 2)


def default_sources(kind, bible_rows):
    """The entry's sheets in role-preference order, deduped by asset, sheets out.

    `bible_rows`: [{role, asset_id, slot}] for ONE entry. Archived rows
    (`slot >= 90`) are a withdrawal, not a preference — excluded, the rule every
    read of bible_assets that feeds a render follows."""
    order = CHAR_ROLES if kind == "character" else ENV_ROLES
    live = [r for r in bible_rows or [] if int(r.get("slot") or 0) < 90]
    out, seen = [], set()
    for role in order:
        for r in sorted((x for x in live if x.get("role") == role),
                        key=lambda x: int(x.get("slot") or 0)):
            if r["asset_id"] not in seen:
                seen.add(r["asset_id"])
                out.append(r)
    return out[:MAX_SOURCES]


def validate_sources(assets, *, project_id, mode=DEFAULT_MODE,
                     ref_resolution=DEFAULT_RESOLUTION, pool=16, allow_sheets=False,
                     roles=None, max_tokens=MAX_TOKENS):
    """Check a proposed source set BEFORE any GPU time is spent.

    `assets`: asset rows in the order they will be stacked; `roles`: optional
    {asset_id: role}. Returns {ok, problems[], warnings[], tokens, per_source[]}.
    A problem blocks creation; a warning is shown and does not. Twinned in
    src/lib/refmods.ts so the browser refuses the same things the job would."""
    roles = roles or {}
    problems, warnings, per = [], [], []
    if not assets:
        problems.append("pick at least one picture")
    if len(assets) > MAX_SOURCES:
        problems.append(f"at most {MAX_SOURCES} pictures in one module (got {len(assets)})")
    if mode not in MODES:
        problems.append(f"mode must be one of {', '.join(MODES)}")
    seen, total = set(), 0
    for a in assets[:MAX_SOURCES]:
        aid = a.get("id")
        label = a.get("b2_key") or aid
        if aid in seen:
            problems.append(f"{label}: listed twice")
            continue
        seen.add(aid)
        if a.get("kind") not in ("image", "frame"):
            problems.append(f"{label}: not a picture ({a.get('kind')})")
            continue
        if a.get("deleted_at"):
            problems.append(f"{label}: is in the bin")
            continue
        # A null project_id is global (a studio library asset attached directly)
        # and is allowed. A different non-null id is another project.
        if project_id and a.get("project_id") and a["project_id"] != project_id:
            problems.append(f"{label}: belongs to another project")
            continue
        w, h = a.get("width"), a.get("height")
        if w and h and min(int(w), int(h)) < MIN_SHORT_EDGE:
            problems.append(f"{label}: {w}x{h} is under {MIN_SHORT_EDGE}px on its short edge")
            continue
        if roles.get(aid) in SHEET_ROLES and not allow_sheets:
            problems.append(f"{label}: a {roles[aid]} sheet is a grid of views — encoded as "
                            f"one reference H3 is shown a grid; pick its single views instead")
            continue
        t = tokens_for(w, h, mode=mode, ref_resolution=ref_resolution, pool=pool)
        if not (w and h):
            warnings.append(f"{label}: size unknown — token cost estimated")
        per.append({"id": aid, "tokens": t})
        total += t
    if mode == "compressed" and pool < 32:
        warnings.append("compressed modules keep colour and large structure and lose "
                        "faces — use Full for a character's identity")
    if max_tokens and total > max_tokens:
        problems.append(f"{total} reference tokens is over the {max_tokens} budget — "
                        f"drop a picture or lower the resolution")
    return {"ok": not problems, "problems": problems, "warnings": warnings,
            "tokens": total, "per_source": per}


def extract_graph(image_names, *, name, project_id, vae, mode=DEFAULT_MODE,
                  concept_type="identity", ref_resolution=DEFAULT_RESOLUTION,
                  pool=16, steps=None, max_tokens=MAX_TOKENS, description="",
                  preview=True, filename_prefix="qamba_refmod",
                  extract_spec=None, inspect_spec=None):
    """Build the creation graph: LoadImage xN -> Extract (saves the file) and,
    for the preview, Inspect (decodes every stored latent frame through the H3
    VAE — what the DiT will actually attend to) -> SaveImage.

    `extract_spec`/`inspect_spec` are the installed nodes' /object_info entries
    (None in tests): the pack is marked "under construction" by its author and
    its inputs move between versions, so the graph is fitted to what is
    installed rather than to the commit this was written against."""
    if not image_names:
        raise ValueError("a reference module needs at least one picture")
    if mode not in MODES:
        raise ValueError(f"unknown refmod mode {mode!r}")
    if concept_type not in CONCEPT_TYPES:
        concept_type = "generic"
    from graphs import _fit_node_inputs
    g = {"1": {"class_type": "VAELoader", "inputs": {"vae_name": vae}}}
    refs = {}
    for i, nm in enumerate(image_names[:MAX_SOURCES], start=1):
        nid = str(10 + i)
        g[nid] = {"class_type": "LoadImage", "inputs": {"image": nm}}
        # V3 Autogrow inputs are NAMESPACED by the group: `refs_image.ref_image_1`.
        # A bare `ref_image_1` is dropped by ComfyUI rather than rejected — a
        # module built from nothing, with nothing in any log (the trap
        # hidream_o1_graph documents for `images.image_N`).
        refs[f"refs_image.ref_image_{i}"] = [nid, 0]
    inputs = {
        "name": slug(name), "mode": MODES[mode], "concept_type": concept_type,
        "vae": ["1", 0], "ref_resolution": int(ref_resolution),
        "pool_h": int(pool), "pool_w": int(pool),
        "latent_frames": 16,
        "identity": int(steps if steps is not None else (0 if mode == "full" else 500)),
        "merge": False, "motion_only": False, "multiplier": 1,
        "max_tokens": int(max_tokens), "extraction_preset": "manual",
        "subfolder": subfolder(project_id), "description": str(description or "")[:600],
        "save": True, "budget_policy": "error", "background_retention": 0.0,
        **refs,
    }
    # _fit_node_inputs drops keys a spec does not declare, and an Autogrow
    # group's children are never in the declared set — so they are added back
    # after fitting rather than fitted away.
    fitted = _fit_node_inputs({k: v for k, v in inputs.items() if "." not in k}, extract_spec)
    fitted.update(refs)
    g["2"] = {"class_type": "MiniMaxH3RefModExtract", "inputs": fitted}
    if preview:
        g["3"] = {"class_type": "MiniMaxH3RefModInspect", "inputs": _fit_node_inputs({
            "mods": ["2", 0], "index": 0, "preview": "stored", "strength": 0.5,
            "vae": ["1", 0], "visual_preview": "full_video"}, inspect_spec)}
        g["4"] = {"class_type": "SaveImage",
                  "inputs": {"images": ["3", 1], "filename_prefix": filename_prefix}}
    return g


def read_header(path):
    """The safetensors header of a module file — JSON only, never the tensors.

    Returns {"meta": refmod_meta dict or {}, "tensors": {name: {dtype, shape}}}.
    Bounded (a header over 2 MiB is refused): the file is attacker-adjacent the
    moment modules are importable, and a header is the one part we parse."""
    with open(path, "rb") as f:
        raw = f.read(8)
        if len(raw) != 8:
            raise ValueError("not a safetensors file (short header)")
        (n,) = struct.unpack("<Q", raw)
        if n <= 0 or n > 2 * 1024 * 1024:
            raise ValueError(f"safetensors header of {n} bytes refused")
        head = json.loads(f.read(n).decode("utf-8"))
    meta_blob = (head.pop("__metadata__", None) or {})
    meta = {}
    raw_meta = meta_blob.get("refmod_meta")
    if isinstance(raw_meta, str):
        try:
            meta = json.loads(raw_meta)
        except ValueError:
            meta = {}
    tensors = {k: {"dtype": v.get("dtype"), "shape": v.get("shape")}
               for k, v in head.items() if isinstance(v, dict)}
    return {"meta": meta, "tensors": tensors}


def summarize_header(hdr):
    """{kind, frames, grid, tokens} off a header, for the bible row and the UI."""
    meta = (hdr or {}).get("meta") or {}
    shape = None
    for t in ((hdr or {}).get("tensors") or {}).values():
        if isinstance(t.get("shape"), list) and len(t["shape"]) >= 4:
            shape = t["shape"]
            break
    out = {"kind": meta.get("kind"), "concept_type": meta.get("concept_type"),
           "version": meta.get("version")}
    if shape and len(shape) == 5:      # [1, 24, T, H, W]
        _b, _c, t, h, w = shape
        out.update(frames=t, grid=[h, w], tokens=int(t) * max(1, h // 2) * max(1, w // 2))
    return out


def merge_module(doc, module):
    """Add or replace one module on an entry's `doc.refmods`, keyed by loader
    name, newest last. Pure: the caller re-reads the row first and writes the
    result, so a concurrent edit to any OTHER doc key is not clobbered."""
    doc = dict(doc or {})
    mods = [m for m in (doc.get("refmods") or []) if isinstance(m, dict)
            and m.get("name") != module.get("name")]
    mods.append(module)
    doc["refmods"] = mods[-LOADER_SLOTS:]
    return doc


def remove_module(doc, name):
    doc = dict(doc or {})
    doc["refmods"] = [m for m in (doc.get("refmods") or [])
                      if isinstance(m, dict) and m.get("name") != name]
    return doc


def active_modules(doc):
    """The modules an entry asks renders to apply: `active` set, file known."""
    return [m for m in (doc or {}).get("refmods") or []
            if isinstance(m, dict) and m.get("active") and m.get("name")
            and m.get("b2_key")]


def compatibility(model_key, mode, *, family=None, refine=None, lora_keys=()):
    """Why a render cannot take a refmod, or [] when it can.

    Refused, and said BEFORE submission: non-H3 families (the Apply node only
    speaks H3 conditioning), any mode but r2v and i2v (r2v is every episode
    block; i2v is the pack guide's own workflow; t2v/flf are untested), and a
    refine pass (its second pass
    reuses the first pass's conditioning chain — untested with injected refs)."""
    reasons = []
    fam = family or ("minimax-h3" if str(model_key or "").startswith("minimax-h3") else None)
    if fam != "minimax-h3":
        reasons.append("reference modules are H3-only — this model is not an H3 row")
    if mode not in ("r2v", "i2v"):
        reasons.append(f"'{mode}' is not a measured reference-module mode — use r2v (or i2v)")
    if refine:
        reasons.append("the refine pass has not been measured with reference modules — turn one off")
    return reasons
