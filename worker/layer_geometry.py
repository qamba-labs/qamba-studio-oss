"""Where a picture layer lands on the timeline frame (ED-1 stage B, ED-11).

The compositor (`compositor.py`) and the preview (`src/lib/layerGeometry.ts`)
have to agree about ONE rectangle per layer: how big it is once scaled, how
big its bounding box is once rotated, and where that box sits on the frame
once it has been moved. The render gets these numbers from ffmpeg's own
arithmetic, so this module is that arithmetic written out — each helper says
which filter it reproduces and how that filter rounds. The TypeScript twin is
pinned against this one by a golden fixture the real Python emits
(`scripts/gen_layer_golden.py`), and this one is pinned against the binary by
`tests/test_layer_geometry_ffmpeg.py`, which measures what ffmpeg actually
built. Neither a hand-written parity test nor a reading of the docs can see an
off-by-one in a rounding rule; a measurement can.

Units are TIMELINE PIXELS throughout. `tx`/`ty` are stored in them (a clip's
position is a fact about the cut, not about how big the editor's stage happens
to be), and the preview converts to stage pixels at the one place it draws.
"""
import math


def _rescale(a, b, c):
    """`av_rescale(a, b, c)`: a*b/c rounded to nearest, ties away from zero —
    the rounding every `-2`/aspect computation in libavfilter's scale uses."""
    if c <= 0:
        return 0
    return (a * b + c // 2) // c


def fit_decrease(cw, ch, W, H):
    """`scale=W:H:force_original_aspect_ratio=decrease` on a `cw`x`ch` input:
    the largest box of the input's aspect that fits the frame. This is the
    size of a CROP WINDOW once `_fit` has scaled it, i.e. the picture a cropped
    layer is made of."""
    cw, ch = max(1, int(cw)), max(1, int(ch))
    return min(_rescale(H, cw, ch), W), min(_rescale(W, ch, cw), H)


def scaled(w, h, s):
    """`scale='trunc(iw*s/2)*2':-2` — the width truncated to even, the height
    kept in proportion and rounded to even the way `-2` does."""
    s = float(s)
    if s == 1:
        return int(w), int(h)
    sw = max(2, math.trunc(w * s / 2) * 2)
    sh = max(2, _rescale(sw, int(h), int(w) * 2) * 2)
    return sw, sh


def rotated(w, h, deg):
    """The canvas `rotate=...:ow='rotw(a)':oh='roth(a)'` builds: the rotated
    rectangle's bounding box, rounded half-up as `vf_rotate` rounds it."""
    deg = float(deg)
    if deg % 360 == 0:
        return int(w), int(h)
    a = math.radians(deg)
    c, s = abs(math.cos(a)), abs(math.sin(a))
    return int(w * c + h * s + 0.5), int(w * s + h * c + 0.5)


def _overlay_xy(v):
    """`overlay`'s x/y: the expression is evaluated as a double, truncated
    toward zero and then aligned DOWN to the main input's chroma grid — even,
    for the yuv420 the compositor overlays in (`normalize_xy`)."""
    return int(v) & ~1


def place(W, H, lw, lh, *, scale=1.0, rotate=0.0, tx=0, ty=0):
    """A `lw`x`lh` layer scaled about its centre, rotated, and moved by
    (`tx`, `ty`) on a `W`x`H` frame. -> {w, h: the scaled layer; bw, bh: its
    rotated bounding box; x, y: that box's top-left on the frame}.

    The layer's centre starts on the frame's centre — an uncropped layer IS the
    fitted frame, and a crop window is fitted and centred by `_fit` — so moving
    it by (0, 0) leaves it exactly where the base-lane render would have put it.
    """
    w, h = scaled(lw, lh, scale)
    bw, bh = rotated(w, h, rotate)
    return {"w": w, "h": h, "bw": bw, "bh": bh,
            "x": _overlay_xy((W - bw) / 2 + float(tx or 0)),
            "y": _overlay_xy((H - bh) / 2 + float(ty or 0))}
