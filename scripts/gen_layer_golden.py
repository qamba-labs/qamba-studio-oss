#!/usr/bin/env python3
"""Golden fixtures for the layer geometry, emitted by the REAL Python.

`src/lib/layerGeometry.ts` is a twin of `worker/layer_geometry.py`, which is
ffmpeg's rounding written out and measured against the binary
(`worker/tests/test_layer_geometry_ffmpeg.py`). This is what stops the twin
drifting: real cases go through the Python, the numbers are committed, and
`layerGeometry.test.ts` asserts the TypeScript reproduces every one. A drift
here is a gizmo that snaps a layer to a place the render does not put it.

    python3 scripts/gen_layer_golden.py            # write
    python3 scripts/gen_layer_golden.py --check    # fail if stale

`--check` is what `worker/tests/test_layer_golden.py` runs.
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "worker"))
import layer_geometry as LG  # noqa: E402

OUT = os.path.join(ROOT, "src", "lib", "__fixtures__", "layer_geometry.json")

FRAMES = [(1280, 720), (1920, 1080), (1080, 1920), (1280, 704), (320, 180)]
SOURCES = [(1280, 704), (864, 480), (704, 704), (720, 1280), (1283, 701), (90, 180)]
SCALES = [1, 0.25, 0.37, 0.5, 0.9, 1.5, 2]
ANGLES = [0, 5, -12.5, 17, 45, 90, 179.5]
MOVES = [(0, 0), (37, -21), (-150, 40), (1000, 0), (-7, -9)]


def build():
    fits, sc, rot, pl = [], [], [], []
    for W, H in FRAMES:
        for cw, ch in SOURCES:
            w, h = LG.fit_decrease(cw, ch, W, H)
            fits.append({"in": [cw, ch, W, H], "out": [w, h]})
    for w, h in SOURCES:
        for s in SCALES:
            sw, sh = LG.scaled(w, h, s)
            sc.append({"in": [w, h, s], "out": [sw, sh]})
        for a in ANGLES:
            bw, bh = LG.rotated(w, h, a)
            rot.append({"in": [w, h, a], "out": [bw, bh]})
    for W, H in FRAMES[:3]:
        for (lw, lh) in [(W, H)] + [LG.fit_decrease(cw, ch, W, H) for cw, ch in SOURCES[:3]]:
            for s in (1, 0.37):
                for a in (0, 17):
                    for tx, ty in MOVES[:3]:
                        p = LG.place(W, H, lw, lh, scale=s, rotate=a, tx=tx, ty=ty)
                        pl.append({"in": [W, H, lw, lh, s, a, tx, ty], "out": p})
    return {"fit_decrease": fits, "scaled": sc, "rotated": rot, "place": pl}


def main():
    doc = build()
    text = json.dumps(doc, indent=1) + "\n"
    counts = ", ".join(f"{len(v)} {k}" for k, v in doc.items())
    if "--check" in sys.argv:
        have = open(OUT).read() if os.path.exists(OUT) else ""
        if have != text:
            print("layer_geometry.json is STALE — run: python3 scripts/gen_layer_golden.py")
            sys.exit(1)
        print(f"layer golden ok — {counts}")
        return
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    open(OUT, "w").write(text)
    print(f"wrote {OUT} — {counts}")


if __name__ == "__main__":
    main()
