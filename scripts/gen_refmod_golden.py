#!/usr/bin/env python3
"""Write the golden fixture that pins src/lib/refmods.ts to worker/refmods.py
(COSTU-25): token cost, source validation, default sources, compatibility.
`--check` fails instead of writing when the committed fixture is stale."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "worker"))
import refmods as RM  # noqa: E402

OUT = os.path.join(HERE, "..", "src", "lib", "__fixtures__", "refmod_golden.json")


def A(aid, **kw):
    return {"id": aid, "kind": "image", "b2_key": f"refs/{aid}.png", "project_id": "p1",
            "width": 1024, "height": 1024, "deleted_at": None, **kw}


TOKENS = [(1024, 1024, "full", 1024, 16), (512, 512, "full", 1024, 16),
          (768, 1344, "full", 1024, 16), (3000, 1500, "full", 1024, 16),
          (2048, 2048, "full", 2048, 16), (1024, 1024, "compressed", 1024, 16),
          (1344, 768, "compressed", 1024, 32), (1000, 750, "compressed", 1024, 16),
          (None, None, "compressed", 1024, 16), (None, 800, "full", 1024, 16)]

VALIDATE = [
    ("two squares", [A("a"), A("b")], {}),
    ("every refusal at once",
     [A("a"), A("a"), A("v", kind="video"), A("d", deleted_at="x"), A("o", project_id="p2"),
      A("s", width=200, height=900), A("t")], {"roles": {"t": "turnaround"}}),
    ("a sheet on request", [A("t")], {"roles": {"t": "coverage"}, "allow_sheets": True}),
    ("over budget", [A(f"x{i}", width=2048, height=2048) for i in range(6)],
     {"ref_resolution": 2048}),
    ("compressed warns", [A("a")], {"mode": "compressed"}),
    ("unknown size", [A("u", width=None, height=None)], {}),
    ("nothing", [], {}),
    ("bad mode", [A("a")], {"mode": "turbo"}),
]

DEFAULTS = [("character", [{"role": "turnaround", "asset_id": "t", "slot": 0},
                           {"role": "full_body", "asset_id": "b", "slot": 0},
                           {"role": "face", "asset_id": "f_old", "slot": 91},
                           {"role": "face", "asset_id": "f", "slot": 0},
                           {"role": "side", "asset_id": "b", "slot": 0}]),
            ("environment", [{"role": "coverage", "asset_id": "c", "slot": 0},
                             {"role": "detail", "asset_id": "d", "slot": 1},
                             {"role": "master", "asset_id": "m", "slot": 0}])]

COMPAT = [("minimax-h3-pdd", "r2v", None), ("minimax-h3", "i2v", None),
          ("ltx-25", "r2v", None), ("minimax-h3", "t2v", None),
          ("minimax-h3-turbo", "r2v", {"scale": 1.25}), (None, "flf", None)]


def build():
    return json.dumps({
        "tokens": [{"w": w, "h": h, "mode": m, "res": r, "pool": p,
                    "out": RM.tokens_for(w, h, mode=m, ref_resolution=r, pool=p)}
                   for w, h, m, r, p in TOKENS],
        "validate": [{"name": n, "assets": a, "opts": o,
                      "out": RM.validate_sources(a, project_id="p1", **o)}
                     for n, a, o in VALIDATE],
        "defaults": [{"kind": k, "rows": rows,
                      "out": [r["asset_id"] for r in RM.default_sources(k, rows)]}
                     for k, rows in DEFAULTS],
        "compat": [{"model": m, "mode": md, "refine": rf,
                    "out": RM.compatibility(m, md, refine=rf)} for m, md, rf in COMPAT],
        "slug": [{"in": s, "out": RM.slug(s)} for s in
                 ("Mira Vale", "  ", "Kai — rooftop coat!", "a" * 60, "../x")],
    }, indent=1, sort_keys=True) + "\n"


if __name__ == "__main__":
    text = build()
    if "--check" in sys.argv:
        cur = open(OUT).read() if os.path.exists(OUT) else ""
        if cur != text:
            sys.exit("refmod_golden.json is stale — run scripts/gen_refmod_golden.py")
        print("refmod_golden.json current")
    else:
        open(OUT, "w").write(text)
        print(f"wrote {OUT}")
