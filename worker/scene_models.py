"""Which video model each scene of an episode renders on, and how long one pass
of it may be.

A scene names its own model in `scenes.meta.video_model` (a CATALOG id, written
by the storyboard's per-scene picker). Absent, the scene renders on the model
the launch names. The block's `params.model_key` is then a model_map key.

Limits come from the capability contract's frame grids. A scene that names a
CLOUD model — a project planned in the hosted studio can — is refused by name:
nothing in this build renders one.
"""
import video_capabilities as VC

# Stamped on a block whose model came from its scene's own pick, so a later
# re-render knows it was chosen for THIS shot and the project's default video
# model must not replace it (director/tools.js renderParams and its twin).
FROM_SCENE = "scene"


def scene_pick(scene):
    """The catalog id a scene names for itself, or None."""
    v = ((scene or {}).get("meta") or {}).get("video_model")
    return v.strip() if isinstance(v, str) and v.strip() else None


def model_key_of(model_id):
    """A pick as a block's `model_key`: its model_map key, or the catalog id
    itself for a cloud model (`plan_for` refuses that by name)."""
    if VC.is_hosted_block_model(model_id):
        return model_id
    import director_tools
    return director_tools._model_key(model_id)


def limits_for(model_key, *, extended=False):
    """Block limits for a block model key, or None when nothing publishes any.
    A machine with no model map (a test harness) reads every studio model on
    H3's grid, the way every launch did before the contract."""
    status, entry = VC.model_entry(model_key)
    if status == "unreadable":
        return VC.grid_limits("h3", extended=extended)
    return VC.block_limits(entry, extended=extended) if entry else None


def plan_for(scenes, default_key, *, extended=False, cap=None):
    """{scene id: {"key", "model_id", "picked", "limits"}} for every scene.

    `cap(ms)` is this machine's own ceiling on a pass
    (memory_budget.block_cap_ms). Raises with the scene's own name when its
    model cannot render a block."""
    out = {}
    for s in scenes:
        pick = scene_pick(s)
        key = model_key_of(pick) if pick else default_key
        who = f"scene {s.get('slug') or s.get('id')}" if pick else "this episode"
        if VC.is_hosted_block_model(key):
            raise ValueError(f"{key} is a cloud model this build does not have. "
                             f"Pick another video model for {who}")
        lim = limits_for(key, extended=extended)
        if lim is None:
            raise ValueError(
                f"{pick or key} publishes no length limits a block can be planned to "
                f"(video capability contract {VC.VERSION}). Pick another video model for {who}")
        ceiling = lim["block_max_ms"]
        out[s["id"]] = {"key": key, "model_id": pick, "picked": bool(pick), "limits": lim,
                        "max_content_ms": ceiling if cap is None else cap(ceiling)}
    return out


def planner_limits(entry):
    """What `planner.plan_blocks` reads off a scene."""
    return {"model": entry["key"], "max_content_ms": entry["max_content_ms"]}


def summary(plan):
    """"minimax-h3-pdd to 14.3 s, ltx-2.5 to 9.1 s" for the log."""
    seen = {}
    for e in plan.values():
        seen.setdefault(e["key"], e["max_content_ms"])
    return ", ".join(f"{k} to {ms / 1000:g} s" for k, ms in seen.items())
