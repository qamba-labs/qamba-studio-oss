"""Picture layers over the base lane, in one filtergraph (ED-1 stage B).

The preview stacks every video lane (`PreviewPlayer`, one absolutely placed
element per clip, lane by lane, higher lanes on top); the render laid down V1
and nothing else, so anything on V2 played in the editor and was missing from
the file. This builds the missing half: each clip on a lane above the base is
an OVERLAY on the base lane's assembled picture, at its own timeline time,
bottom lane first and, within a lane, in time order.

What a layer IS has to be what the stage draws, or the export is a different
cut from the one that was approved:

- An uncropped layer is the clip's picture fitted to the frame WITH its black
  letterbox bars — `.pv-layer` fills the stage with a black background and
  `object-fit: contain`s the picture inside it, so a 1280x704 take on a
  1280x720 cut is an opaque cutaway, not a picture with two strips of the
  lane below showing through. The per-clip intermediate is exactly that frame.
- A cropped layer is only its crop window — the stage clips the element to it
  (`layerStyle`'s clip-path), so outside the window the lane below shows. The
  intermediate for one is rendered unpadded (`build_clip_filter(pad=False)`).
- Scale, rotation and position are applied HERE, about the layer's centre,
  with the corners a rotation opens transparent (CSS rotates the element, and
  outside the element there is nothing). Opacity and fades are alpha.

The base lane keeps all of this baked into its own intermediates: over the
black the stage shows under V1, "transparent" and "black" are the same pixel,
so a V1 transform or fade costs no composite and the cut keeps its one-copy
assembly. Only a lane above it opens this graph.

Everything here is pure string building; `handlers/render.py` owns the inputs,
the audio and the encode. A layer can be any picture source — `still` loops a
single image, which is what a rasterised title (ED-10) will be, and a PNG's own
alpha survives because the chain starts in `yuva420p`.
"""
import mix

#: One frame at 24 fps — the slack within which two clips on one lane TOUCH,
#: so a dissolve into the second holds the first's last frame. Twin of
#: src/lib/dissolve.ts TOUCH_MS.
TOUCH_MS = 1000.0 / 24


def layer_look(ops, ms):
    """-> the look a layer carries: geometry, opacity and fades, from its ops.

    Several transform ops compose the way `_compose_transform` composes them
    for the base lane (scales and opacities multiply, angles and offsets add);
    the inspector writes one. A fade's two ramps are clamped to the slot by
    the same rule the audio path uses (`mix.clip_fade`), so a clip's picture
    and its sound fade together."""
    look = {"scale": 1.0, "rotate": 0.0, "tx": 0, "ty": 0, "opacity": 1.0}
    kind = "alpha"
    for o in ops or []:
        if not isinstance(o, dict):
            continue
        if o.get("op") == "transform":
            look["scale"] *= float(o.get("scale") or 1)
            look["rotate"] += float(o.get("rotate") or 0)
            look["tx"] += int(o.get("tx") or 0)
            look["ty"] += int(o.get("ty") or 0)
            if o.get("opacity") is not None:
                look["opacity"] *= min(1.0, max(0.0, float(o.get("opacity"))))
        elif o.get("op") == "fade":
            kind = "black" if o.get("kind") == "black" else "alpha"
    fi, fo = mix.clip_fade({"ops": ops, "duration_ms": ms})
    look.update(fade_in=fi, fade_out=fo, fade_kind=kind)
    return look


def input_args(layer, fps):
    """The `-i` for one layer, bounded to what it shows: a video intermediate
    is exactly its slot long already, and `-t` keeps a longer source (a still,
    a title) from being read past it."""
    t = ["-t", f"{layer['ms'] / 1000.0:.3f}"]
    if layer.get("still"):
        return ["-loop", "1", "-framerate", str(fps)] + t + ["-i", layer["file"]]
    return t + ["-i", layer["file"]]


def _fade(t, st_ms, d_ms, kind):
    col = ":color=black" if kind == "black" else ":alpha=1"
    return f"fade=t={t}:st={st_ms / 1000.0:.3f}:d={d_ms / 1000.0:.3f}{col}"


def layer_chain(src, layer, out):
    """`src` (an input label) -> `out`: the layer's look on its own clock, then
    moved onto the timeline's.

    Order matters in two places. Geometry comes before the fades, so a fade is
    of the placed picture (it is the same either way; this is just cheaper on a
    shrunk layer). And the hold — the last frame cloned for a dissolve out of
    this clip on its own lane — comes before the fade-out is evaluated past the
    slot, so a clip that fades out holds its faded last frame, as the stage's
    held layer does."""
    f = ["setpts=PTS-STARTPTS", "format=yuva420p"]
    s, r = float(layer.get("scale") or 1), float(layer.get("rotate") or 0)
    if s != 1:
        f.append(f"scale='trunc(iw*{s}/2)*2':-2")
    if r % 360:
        f.append(f"rotate={r}*PI/180:c=none"
                 f":ow='rotw({r}*PI/180)':oh='roth({r}*PI/180)'")
    hold = int(layer.get("hold_ms") or 0)
    if hold > 0:
        f.append(f"tpad=stop_mode=clone:stop_duration={hold / 1000.0:.3f}")
    ms = int(layer["ms"])
    ramp = min(int(layer.get("ramp_ms") or 0), ms)
    if ramp > 0:
        # a dissolve INTO this clip: linear 0 -> 1, the stage's opacity ramp
        f.append(_fade("in", 0, ramp, "alpha"))
    kind = layer.get("fade_kind") or "alpha"
    fi, fo = int(layer.get("fade_in") or 0), int(layer.get("fade_out") or 0)
    if fi > 0:
        f.append(_fade("in", 0, fi, kind))
    if fo > 0:
        f.append(_fade("out", max(0, ms - fo), fo, kind))
    o = float(layer.get("opacity", 1) if layer.get("opacity") is not None else 1)
    if o < 1:
        f.append(f"lutyuv=a='val*{max(0.0, o):.4f}'")
    f.append(f"setpts=PTS+{int(layer['t_ms']) / 1000.0:.3f}/TB")
    return f"[{src}]{','.join(f)}[{out}]"


def overlay(base, lab, layer, out):
    """`lab` over `base`, centred and then moved by (tx, ty) in timeline pixels
    — the arithmetic `layer_geometry.place` reproduces — and only while it is on
    screen. `eof_action=pass` hands the base through once the layer has run
    out; the `enable` window says the same thing explicitly, so nothing hangs
    on a layer's last frame if a stream reports its end late."""
    tx, ty = int(layer.get("tx") or 0), int(layer.get("ty") or 0)
    t0 = int(layer["t_ms"]) / 1000.0
    t1 = (int(layer["t_ms"]) + int(layer["ms"]) + int(layer.get("hold_ms") or 0)) / 1000.0
    return (f"[{base}][{lab}]overlay=x='(main_w-overlay_w)/2+({tx})'"
            f":y='(main_h-overlay_h)/2+({ty})':eof_action=pass"
            f":enable='gte(t,{t0:.3f})*lt(t,{t1:.3f})'[{out}]")


def graph(layers, *, first_input, base="0:v", fps=24):
    """-> (input args, filtergraph parts, the label the composite ends on).

    `layers` are bottom-to-top: lane by lane, time order within a lane — the
    stage's stacking. `first_input` is the ffmpeg input index the first layer
    will have. With no layers this is `([], [], base)`: the caller maps the
    base as it always did."""
    args, parts, cur = [], [], base
    for n, lay in enumerate(layers):
        k = first_input + n
        args += input_args(lay, fps)
        parts.append(layer_chain(f"{k}:v", lay, f"ly{n}"))
        nxt = f"cv{n}"
        parts.append(overlay(cur, f"ly{n}", lay, nxt))
        cur = nxt
    return args, parts, cur


def held_before(entries, i):
    """The clip a dissolve into `entries[i]` comes FROM on its own lane — the
    previous placed clip that ends within a frame of where this one starts —
    or None, when the dissolve reveals whatever is below. Twin of
    src/lib/dissolve.ts `heldFor`, over one lane's placed layers."""
    cur = entries[i]
    best = None
    for j, e in enumerate(entries):
        if j == i or e["t_ms"] >= cur["t_ms"]:
            continue
        end = e["t_ms"] + e["ms"]
        if abs(end - cur["t_ms"]) > TOUCH_MS:
            continue
        if best is None or end > entries[best]["t_ms"] + entries[best]["ms"]:
            best = j
    return best
