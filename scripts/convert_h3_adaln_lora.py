#!/usr/bin/env python3
"""Convert an H3 LoRA's AdaLN modules to the other AdaLN layout.

The math and every refusal live in `worker/lora_adaln.py` (the desktop's
bundled Python reaches it there too); this is the command-line entry point.

TWO MODES.

  convert (the default)   one or more adapter files -> converted siblings
                          `<stem>.adaln-<layout>-<trunk>.safetensors`, written
                          beside each source. Refuses, writing nothing, on a
                          relative-error gate (default 1e-3) or on an AdaLN
                          part it cannot re-express (DoRA, LoKr, LoHa, ...).

  --patch-map MAP --keys  rewrite a model_map's `style_loras` values for those
                          keys to MODE-KEYED siblings, `{fl2va: …, ref2va: …}`,
                          on every FULL-layout H3 entry (and a variant's baked
                          `style_lora`, which is fl2va-only). Touches no
                          weights; the output is byte-identical to the input
                          everywhere else (`json.dumps(indent=1)` is the file's
                          own format). Table-layout entries — the fl2va+ref2va
                          hybrid — are left alone: the originals already apply
                          whole there.

A table-layout adapter (lora_A [r, 8]) picked on a FULL-layout checkpoint
logs 50 `ERROR lora … adaln_proj` lines and loses its AdaLN modulation (the
catalogue's `partial`). Converting it writes one sibling per trunk; every line
of the output names the three errors (math / stored / vs the model), and all
three should be well under 1e-3. `--refit-from TRUNK=CHECKPOINT` refits
against a checkpoint you have, which also measures the true error.

A conversion is idempotent: an existing sibling is skipped unless --force.
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "worker"))

import lora_adaln as LA  # noqa: E402

# The pod's full-layout H3 checkpoints, by trunk. An entry qualifies for the
# patch only when EVERY mode it declares loads one of these — the hybrid
# (table layout) and any future checkpoint whose layout nobody checked do not.
FULL_CKPT = re.compile(r"^minimax_h3_(fl2va|ref2va)_int8_convrot\.safetensors$")


def entry_trunks(entry):
    """The trunks a full-layout H3 entry loads, or None for anything else."""
    trunks = set()
    for spec in (entry.get("modes") or {}).values():
        m = FULL_CKPT.match(spec.get("checkpoint") or "")
        if not m:
            return None
        trunks.add(m.group(1))
    return trunks or None


def patch_map(doc, keys, tier="aws"):
    """Rewrite `doc` in place; returns the list of changes, for the log.

    A key whose value is already mode-keyed is left as it is (re-running is a
    no-op), and a key given here that no entry declares as a plain filename is
    reported — a typo in `--keys` must not look like success."""
    models = doc[tier]["models"]
    originals = {}
    for entry in models.values():
        for k, v in (entry.get("style_loras") or {}).items():
            if k in keys and isinstance(v, str):
                originals.setdefault(k, v)
    missing = [k for k in keys if k not in originals]
    changes = []
    for name, entry in models.items():
        trunks = entry_trunks(entry)
        if not trunks:
            continue
        table = entry.get("style_loras") or {}
        for k in keys:
            v = table.get(k)
            if isinstance(v, str):
                table[k] = {t: LA.sibling_name(v, "full", t) for t in sorted(trunks)}
                changes.append(f"{name}: style_loras.{k} -> {table[k]}")
        baked = entry.get("style_lora")
        for k, orig in originals.items():
            if baked == orig:
                if trunks != {"fl2va"}:
                    raise SystemExit(f"{name} bakes {orig} but loads {sorted(trunks)} — a baked "
                                     f"style_lora has no mode dimension; split the entry first")
                entry["style_lora"] = LA.sibling_name(orig, "full", "fl2va")
                changes.append(f"{name}: style_lora -> {entry['style_lora']}")
    return changes, missing


def main(argv):
    if "--patch-map" not in argv:
        return LA.main(argv)
    import argparse

    ap = argparse.ArgumentParser(prog="convert_h3_adaln_lora --patch-map")
    ap.add_argument("--patch-map", required=True, help="model_map JSON to rewrite in place")
    ap.add_argument("--keys", required=True, help="comma-separated style_loras keys")
    ap.add_argument("--tier", default="aws")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    keys = [k.strip() for k in a.keys.split(",") if k.strip()]
    with open(a.patch_map) as f:
        text = f.read()
    doc = json.loads(text)
    changes, missing = patch_map(doc, keys, a.tier)
    for c in changes:
        print(c)
    for k in missing:
        print(f"'{k}' is not declared as a plain filename by any entry — nothing to point at")
    out = json.dumps(doc, indent=1) + "\n"
    if a.dry_run or out == text:
        print("no change written" if out == text else "(dry run — nothing written)")
        return 1 if missing else 0
    with open(a.patch_map, "w") as f:
        f.write(out)
    print(f"wrote {a.patch_map}: {len(changes)} change(s)")
    return 1 if missing else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
