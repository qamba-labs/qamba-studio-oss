"""The video capability contract (COSTU-20) — Python twin of
director/video_capabilities.js.

One versioned JSON (director/video_capabilities.json) says what each video
model can be asked for; both modules answer the same cases in
director/video_capabilities.cases.json (tests/test_video_capabilities.py and
director/video_capabilities.test.mjs), so the worker and the browser cannot
drift into two limits.

Limits only: an entry here is not proof a model renders well at its limit.
Stdlib only — the desktop bundles this tree to a Python that has `requests`
and nothing else.
"""
import json
import math
import re
from pathlib import Path

_DIR = Path(__file__).resolve().parent.parent / "director"
CONTRACT = json.loads((_DIR / "video_capabilities.json").read_text())
SCHEMAS = json.loads((_DIR / "atlas_schemas.json").read_text())
VERSION = CONTRACT["version"]
ATLAS_MODES = dict(CONTRACT["atlas_modes"])


class CapabilityError(ValueError):
    """A capability refusal: `code` says which limit, `detail` the numbers."""

    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.detail = detail or {}


def frames_to_ms(frames, fps=24):
    """h3_timing.frames_to_ms — rounded whole milliseconds."""
    return round(int(frames) * 1000 / fps)


def frames_to_ms_floor(frames, fps=24):
    """The longest whole-millisecond request that still maps to `frames`
    (the worker re-derives counts with a ceiling)."""
    return (int(frames) * 1000) // int(fps)


def ms_to_frames_ceil(ms, fps=24):
    return math.ceil(ms * fps / 1000)


def grid_of(entry):
    """The grid a model renders on, from its own fps/frame_base/frame_rem."""
    if not entry:
        return None
    try:
        fps, base, rem = (float(entry.get("fps")), float(entry.get("frame_base")),
                          float(entry.get("frame_rem")))
    except (TypeError, ValueError):
        return None
    for gid, g in CONTRACT["grids"].items():
        if g["fps"] == fps and g["frame_base"] == base and g["frame_rem"] == rem:
            return gid
    return None


def grid_limits(grid_id, *, extended=False):
    g = CONTRACT["grids"].get(grid_id)
    if not g:
        return None
    ext = bool(extended and g.get("extended_max_frames"))
    max_frames = g["extended_max_frames"] if ext else g["max_frames"]
    cap_frames = g["extended_cap_frames"] if ext else g["cap_frames"]
    return {
        "grid": grid_id, "fps": g["fps"], "frame_base": g["frame_base"],
        "frame_rem": g["frame_rem"], "min_frames": g["min_frames"],
        "max_frames": max_frames, "cap_frames": cap_frames,
        "warmup_frames": g["warmup_frames"],
        "clip_min_ms": frames_to_ms_floor(g["min_frames"], g["fps"]),
        "clip_max_ms": frames_to_ms_floor(max_frames, g["fps"]),
        "block_min_ms": g["block_min_ms"],
        "block_max_ms": frames_to_ms(cap_frames - g["warmup_frames"], g["fps"]),
    }


def pad_frames(grid_id, frames):
    """Round a frame count UP onto a grid (never below its shortest count)."""
    g = CONTRACT["grids"][grid_id]
    n = max(math.ceil(frames), g["min_frames"])
    return n + (g["frame_rem"] - n) % g["frame_base"]


def atlas_endpoint(api_model, mode="t2v"):
    m = ATLAS_MODES.get(mode)
    if not api_model or not m:
        return None
    ep = f"{api_model}/{m}"
    return ep if ep in SCHEMAS else None


def atlas_durations(endpoint):
    """Accepted whole seconds; the vendor's -1 ("model chooses") is dropped."""
    d = ((SCHEMAS.get(endpoint) or {}).get("fields") or {}).get("duration")
    if not d:
        return []
    if isinstance(d.get("enum"), list):
        return sorted({n for n in d["enum"]
                       if isinstance(n, (int, float)) and not isinstance(n, bool)
                       and float(n).is_integer() and n > 0})
    lo = max(1, math.ceil(float(d.get("minimum", 1))))
    hi = math.floor(float(d.get("maximum", 0)))
    return list(range(lo, hi + 1))


def atlas_render_seconds(endpoint, ms):
    want = max(1, math.ceil(ms / 1000))
    ok = [s for s in atlas_durations(endpoint) if s >= want]
    return min(ok) if ok else None


def _name(row):
    return row.get("display_name") or row.get("id")


def video_limits(row, mode="t2v"):
    """What a catalog video row can be asked for, in one mode."""
    if not row or row.get("kind") != "video":
        raise CapabilityError("not_video", "A video model is required.")
    modes = row.get("modes") or []
    if modes and mode not in modes:
        raise CapabilityError("mode_unsupported", f"{_name(row)} does not support {mode}.",
                              {"model_id": row.get("id"), "mode": mode})
    try:
        fps = float(row.get("fps")) or None
    except (TypeError, ValueError):
        fps = None
    base = {"model_id": row.get("id"), "version": VERSION, "choices_s": None, "grid": None,
            "endpoint": None, "frame_base": None, "frame_rem": None, "fps": fps}
    if row.get("provider") == "atlas":
        api_model = ((row.get("local_files") or {}).get("api_model")
                     or CONTRACT.get("atlas_models", {}).get(row.get("id") or "_"))
        endpoint = atlas_endpoint(api_model, mode)
        if not endpoint:
            raise CapabilityError("no_endpoint",
                                  f"No verified Atlas schema for {row.get('id')} in {mode}.",
                                  {"model_id": row.get("id"), "mode": mode})
        media = CONTRACT["atlas_media"].get(endpoint) or {}
        choices = atlas_durations(endpoint)
        out = dict(base, source="atlas_schema", endpoint=endpoint, frame_base=24, frame_rem=0,
                   fps=24, min_ms=choices[0] * 1000 if choices else None,
                   max_ms=choices[-1] * 1000 if choices else None,
                   choices_s=choices or None)
        if media.get("source_video"):
            out["source_video_max_ms"] = media["source_video"]["max_s"] * 1000
        return out
    grid = grid_of(row) if row.get("provider") == "local" else None
    if grid:
        g = grid_limits(grid)
        return dict(base, source="grid", grid=grid, frame_base=g["frame_base"],
                    frame_rem=g["frame_rem"], fps=g["fps"],
                    min_ms=g["clip_min_ms"], max_ms=g["clip_max_ms"])
    if row.get("provider") == "minimax":
        h = CONTRACT["hosted"]["minimax"]
        return dict(base, source="hosted", min_ms=h["min_seconds"] * 1000,
                    max_ms=h["max_seconds"] * 1000,
                    choices_s=list(range(h["min_seconds"], h["max_seconds"] + 1)))

    def _pos(v):
        try:
            v = float(v)
        except (TypeError, ValueError):
            return None
        return v if math.isfinite(v) and v > 0 else None
    lo = _pos((row.get("capabilities") or {}).get("min_seconds"))
    hi = _pos(row.get("max_seconds"))
    return dict(base, source="catalog", min_ms=lo * 1000 if lo else None,
                max_ms=hi * 1000 if hi else None)


def _fmt_s(ms):
    return f"{ms / 1000:.3f}".rstrip("0").rstrip(".")


def video_window(row, duration_ms, *, mode="t2v"):
    """The length a render will have, or a refusal. Over the maximum is always
    a refusal (`over_max`, needs a split or a re-plan) — never a clamp."""
    if (isinstance(duration_ms, bool) or not isinstance(duration_ms, (int, float))
            or not math.isfinite(duration_ms) or duration_ms <= 0):
        raise CapabilityError("bad_duration",
                              "A video duration must be a positive number of milliseconds.")
    cap = video_limits(row, mode)
    if cap["max_ms"] is not None and duration_ms > cap["max_ms"]:
        raise CapabilityError(
            "over_max",
            f"{duration_ms / 1000:.2f}s is longer than {_name(row)} renders in one pass "
            f"({_fmt_s(cap['max_ms'])}s). Split it or re-plan before rendering.",
            {"needs_replan": True, "requested_ms": duration_ms, "max_ms": cap["max_ms"],
             "model_id": row.get("id"), "mode": mode})
    if cap["source"] in ("atlas_schema", "hosted"):
        if not cap["choices_s"]:
            raise CapabilityError("no_duration", "This endpoint takes its length from its source video.")
        want = max(1, math.ceil(duration_ms / 1000))
        seconds = next(s for s in cap["choices_s"] if s >= want)
        return {"requested_ms": duration_ms, "render_ms": seconds * 1000, "seconds": seconds,
                "frames": None, "padded": seconds * 1000 > duration_ms, "capability": cap}
    if cap["source"] == "grid":
        frames = pad_frames(cap["grid"], duration_ms * cap["fps"] / 1000)
        render_ms = frames_to_ms(frames, cap["fps"])
        return {"requested_ms": duration_ms, "render_ms": render_ms, "seconds": None,
                "frames": frames, "padded": render_ms > duration_ms, "capability": cap}
    if cap["min_ms"] is not None and duration_ms < cap["min_ms"]:
        raise CapabilityError("under_min", f"{_name(row)} renders at least {cap['min_ms'] / 1000:g}s.",
                              {"requested_ms": duration_ms, "min_ms": cap["min_ms"],
                               "model_id": row.get("id"), "mode": mode})
    return {"requested_ms": duration_ms, "render_ms": duration_ms, "seconds": None,
            "frames": None, "padded": False, "capability": cap}


def block_limits(entry, *, extended=False):
    """Episode-block limits for the model an episode renders on, from its
    model_map entry (or catalog row). None when it has no known grid."""
    grid = grid_of(entry)
    return grid_limits(grid, extended=extended and grid == "h3") if grid else None


# The endpoint mode a storyboard block uses on an Atlas model: references first
# (the cast, the place and the recorded lines go there), then an opening frame,
# then text. Twins of video_capabilities.js.
_HOSTED_BLOCK_MODES = ("r2v", "i2v", "t2v")
_NATIVE_TIERS = ("360p", "480p", "720p", "1080p")


def is_hosted_block_model(model_id):
    """Is this block model a supplier's model rather than one the studio's own
    GPUs render? A block's `params.model_key` is then the CATALOG id."""
    return (isinstance(model_id, str) and not model_id.startswith("_")
            and bool(CONTRACT["atlas_models"].get(model_id)))


def hosted_block_limits(model_id):
    """Block limits for a hosted Atlas video model, off the vendor's own
    schema: how long one pass may be and what it can be handed. None for
    anything that is not one. A model that renders longer tomorrow needs a new
    schema snapshot and nothing here."""
    if not is_hosted_block_model(model_id):
        return None
    api_model = CONTRACT["atlas_models"][model_id]
    mode = next((m for m in _HOSTED_BLOCK_MODES
                 if atlas_endpoint(api_model, m) and atlas_durations(atlas_endpoint(api_model, m))), None)
    if not mode:
        return None
    endpoint = atlas_endpoint(api_model, mode)
    seconds = atlas_durations(endpoint)
    media = CONTRACT["atlas_media"].get(endpoint) or {}
    refs = media.get("refs")
    frames = (CONTRACT["atlas_media"].get(atlas_endpoint(api_model, "i2v") or "") or {}).get("frames")

    def cap(kind):
        if not refs:
            return 0
        n = (refs.get(kind) or {}).get("max")
        return n if n is not None else (refs.get("combined_max") or 0)
    offered = [r for r in ((SCHEMAS[endpoint]["fields"].get("resolution") or {}).get("enum") or [])
               if r in _NATIVE_TIERS]
    total = ((refs or {}).get("audio") or {}).get("total_max_s")
    return {
        "plane": "hosted", "model_id": model_id, "api_model": api_model, "mode": mode,
        "endpoint": endpoint, "grid": None,
        "block_min_ms": max(CONTRACT["grids"]["h3"]["block_min_ms"], seconds[0] * 1000),
        "block_max_ms": seconds[-1] * 1000,
        "max_images": cap("images"), "max_audio": cap("audio"),
        "audio_total_max_ms": total * 1000 if total is not None else None,
        "opens_on_frame": bool(frames), "ends_on_frame": bool((frames or {}).get("end")),
        "tiers": sorted(offered, key=lambda r: int(r[:-1])) if offered else ["720p"],
        "prompt_max_chars": media.get("prompt_max_chars"),
    }


def hosted_render_size(model_id, width, height):
    """The size a hosted block is asked for: the episode's own shape at the
    smallest tier that is not SMALLER than the episode, else the largest the
    model has. The quote and the adapter both take the tier nearest the short
    edge, so asking for a tier's exact edge is what makes them agree."""
    lim = hosted_block_limits(model_id)
    if not lim:
        return None
    w = int(width) if width and int(width) > 0 else 1280
    h = int(height) if height and int(height) > 0 else 720
    short, long_ = min(w, h), max(w, h)
    # 704 is the 720p family's own height on the studio's grid.
    tier = next((t for t in lim["tiers"] if int(t[:-1]) >= short - 16), lim["tiers"][-1])
    edge = int(tier[:-1])
    other = math.floor(long_ * edge / short / 2 + 0.5) * 2
    return ({"tier": tier, "width": other, "height": edge} if w >= h
            else {"tier": tier, "width": edge, "height": other})


def model_entry(model_key, mm=None):
    """(status, entry) for a model_map key on this worker's tier: status is
    "ok", "absent" (no such model) or "unreadable" (no model map here — a test,
    or a machine without one). Callers fall back to the old H3 behaviour only
    on "unreadable"; an absent model is a real answer."""
    try:
        import resolve as R
        m = mm or R.load_map()
        models = (m.get(R.TIER) or {}).get("models") or {}
    except (OSError, ValueError, KeyError, TypeError):
        return "unreadable", None
    entry = models.get(model_key)
    return ("ok", entry) if entry else ("absent", None)


def model_block_limits(model_key, *, extended=False, mm=None):
    """`block_limits` for a model_map key on this worker's tier, or None when
    the model is unknown, has no grid, or the map cannot be read."""
    status, entry = model_entry(model_key, mm)
    return block_limits(entry, extended=extended) if status == "ok" else None


def model_grid(model_key, mm=None):
    status, entry = model_entry(model_key, mm)
    return grid_of(entry) if status == "ok" else None


def plan_render(grid_id, content_ms, *, warmup_f=None, cooldown_f=6, extended=False):
    """h3_timing.plan_block on ANY contract grid: render long (warmup + content
    + cooldown), padded UP onto the grid, shedding cooldown then warmup to stay
    under the cap. Returns the same TimingPlan, so the trim and the audio slice
    read it unchanged. Raises when the content alone cannot fit one pass."""
    import h3_timing as T
    g = grid_limits(grid_id, extended=extended)
    fps = g["fps"]
    cap = g["max_frames"]
    warmup_f = g["warmup_frames"] if warmup_f is None else int(warmup_f)
    cooldown_f = int(cooldown_f)
    if isinstance(content_ms, bool) or not isinstance(content_ms, (int, float)) or content_ms <= 0:
        raise CapabilityError("bad_duration", "content_ms must be positive")
    content_f = ms_to_frames_ceil(content_ms, fps)
    if content_f > cap:
        raise CapabilityError("over_max",
                              f"content {content_ms}ms needs {content_f}f > {cap}f max",
                              {"needs_replan": True, "requested_ms": content_ms,
                               "max_frames": cap, "grid": grid_id})
    render_f = pad_frames(grid_id, content_f + warmup_f + cooldown_f)
    while render_f > cap and cooldown_f > 0:
        cooldown_f -= 1
        render_f = pad_frames(grid_id, content_f + warmup_f + cooldown_f)
    while render_f > cap and warmup_f > 0:
        warmup_f -= 1
        render_f = pad_frames(grid_id, content_f + warmup_f + cooldown_f)
    if render_f > cap:
        raise CapabilityError("over_max", f"content {content_ms}ms cannot fit a single pass",
                              {"needs_replan": True, "requested_ms": content_ms, "grid": grid_id})
    floor = CONTRACT["grids"][grid_id].get("trained_min_frames")
    if floor and render_f < floor:
        render_f = pad_frames(grid_id, floor)
    warmup_ms = frames_to_ms(warmup_f, fps)
    render_ms = frames_to_ms(render_f, fps)
    return T.TimingPlan(content_ms=int(content_ms), warmup_f=warmup_f, cooldown_f=cooldown_f,
                        content_f=content_f, render_f=render_f, render_ms=render_ms,
                        trim_start_ms=warmup_ms, trim_ms=int(content_ms),
                        audio_offset_ms=-warmup_ms, audio_ms=render_ms)


def check_atlas_media(endpoint, media=None):
    """Check an Atlas request's media against the endpoint's documented limits
    BEFORE anything is paid for. Returns {"problems": [...], "unverified": [...]};
    `unverified` names limits a missing duration kept us from checking."""
    media = media or {}
    spec = CONTRACT["atlas_media"].get(endpoint)
    fields = (SCHEMAS.get(endpoint) or {}).get("fields")
    problems, unverified = [], []

    def add(lst, text):
        if text not in lst:
            lst.append(text)
    if not spec or not fields:
        return {"problems": [f"no verified media limits for {endpoint}"], "unverified": []}

    def lst(x):
        return list(x) if isinstance(x, (list, tuple)) else []

    def ms(x):
        if isinstance(x, dict) and x.get("duration_ms") is not None:
            try:
                v = float(x["duration_ms"])
            except (TypeError, ValueError):
                return None
            return v if math.isfinite(v) else None
        return None
    images, videos, audio = lst(media.get("images")), lst(media.get("videos")), lst(media.get("audio"))
    frames = spec.get("frames")
    if frames:
        if not media.get("start"):
            add(problems, "a start frame is required")
        if media.get("end") and not frames.get("end"):
            add(problems, "this endpoint has no last-frame input")
    elif media.get("start") or media.get("end"):
        add(problems, "this endpoint has no start/last-frame input")
    refs = spec.get("refs")
    if not refs:
        if images or videos or audio:
            add(problems, "this endpoint takes no reference media")
    else:
        combined = refs.get("combined_max")
        if combined is not None and len(images) + len(videos) + len(audio) > combined:
            add(problems, f"at most {combined} references in total")
        for kind, items in (("images", images), ("videos", videos), ("audio", audio)):
            r = refs.get(kind) or {}
            if r.get("max") is not None and len(items) > r["max"]:
                add(problems, f"this endpoint takes no reference {kind}" if r["max"] == 0
                    else f"at most {r['max']} reference {kind}")
            lengths = [ms(i) for i in items]
            if any(r.get(k) is not None for k in ("min_s", "max_s", "total_max_s")):
                if items and any(v is None for v in lengths):
                    add(unverified, f"reference {kind} durations")
                noun = "audio" if kind == "audio" else "video"
                for v in lengths:
                    if v is None:
                        continue
                    if r.get("min_s") is not None and v < r["min_s"] * 1000:
                        add(problems, f"each reference {noun} must be at least {r['min_s']}s")
                    if r.get("max_s") is not None and v > r["max_s"] * 1000:
                        add(problems, f"each reference {noun} must be at most {r['max_s']}s")
                known = [v for v in lengths if v is not None]
                if r.get("total_max_s") is not None and sum(known) > r["total_max_s"] * 1000:
                    add(problems, f"reference {kind} must total at most {r['total_max_s']}s")
            if r.get("needs_visual") and items and not images and not videos:
                add(problems, "reference audio needs at least one reference image or video")
        if endpoint.endswith("/reference-to-video") and not (images or videos or audio):
            add(problems, "reference mode needs at least one reference")
    if spec.get("source_video"):
        v = media.get("source_video")
        if not v:
            add(problems, "a source video is required")
        else:
            d = ms(v)
            if d is None:
                add(unverified, "source video duration")
            elif d > spec["source_video"]["max_s"] * 1000:
                add(problems, f"the source video must be at most {spec['source_video']['max_s']}s")
    return {"problems": problems, "unverified": unverified}


def atlas_billable(endpoint):
    return list((CONTRACT["atlas_media"].get(endpoint) or {}).get("billable") or [])


_REF_TAG = re.compile(r"<\s*(Picture|Image|Video|Audio)[_\s]*(\d+)\s*>"
                      r"|@(Image|Picture|Video|Audio)[_\s]*(\d+)"
                      r"|\[(Image|Picture|Video|Audio)[_\s]*(\d+)\]", re.I)


def unbound_reference_tags(prompt, staged=None):
    """Reference tags a prompt names that the request does not stage
    (COSTU-20): a written <Video_1> with no video attached is not a bound
    continuation. Picture/Image tags count start/end frames too."""
    staged = staged or {}
    have = {"picture": (staged.get("images") or 0) + (staged.get("frames") or 0),
            "video": staged.get("videos") or 0, "audio": staged.get("audio") or 0}
    out = []
    for m in _REF_TAG.finditer(str(prompt or "")):
        kind = (m.group(1) or m.group(3) or m.group(5)).lower()
        n = int(m.group(2) or m.group(4) or m.group(6))
        pool = "picture" if kind in ("image", "picture") else kind
        if n > have[pool] and m.group(0) not in out:
            out.append(m.group(0))
    return out
