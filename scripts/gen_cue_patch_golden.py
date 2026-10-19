#!/usr/bin/env python3
"""Write the golden fixtures that pin director/cue_patch.js (re-exported by
src/lib/cueSheet.ts) to worker/cue_sheet.py (COSTU-59): applyCuePatch against
apply_patch, upsertTheme against upsert_theme. `--check` fails instead of
writing when a committed fixture is stale."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "worker"))
import cue_sheet as CS  # noqa: E402

OUT = os.path.join(HERE, "..", "src", "lib", "__fixtures__", "cue_patch_golden.json")
THEMES_OUT = os.path.join(HERE, "..", "src", "lib", "__fixtures__", "cue_theme_golden.json")
RENDER_OUT = os.path.join(HERE, "..", "src", "lib", "__fixtures__", "cue_render_golden.json")

MUSIC = {"id": "d-mu-1", "kind": "music", "status": "planned", "backend": "ace-step",
         "intensity": 3, "theme_id": "main", "source": "derived", "start_ms": 0,
         "end_ms": 12000, "anchor": {"scene": "FLOOD", "base_ms": 0, "offset_ms": 0},
         "needs_review": "scene moved", "history": []}
AMB = {"id": "d-am-1", "kind": "ambience", "status": "planned", "backend": "stable-audio",
       "native_audio_policy": "sweeten", "source": "derived", "start_ms": 1000,
       "end_ms": 9000, "history": []}
SIL = {"id": "d-si-1", "kind": "silence", "status": "silent", "backend": None,
       "intensity": 0, "source": "user", "start_ms": 0, "end_ms": 5000, "history": []}

CASES = [
    ("music intensity to 0 is silence", MUSIC, {"intensity": 0}),
    ("silence intensity up is music again", SIL, {"intensity": "4"}),
    ("kind to silence clears the backend", MUSIC, {"kind": "silence"}),
    ("bad enum is refused and the cue unchanged", MUSIC, {"kind": "karaoke"}),
    ("window move re-anchors and clears review", MUSIC, {"start_ms": 2000, "end_ms": 14000}),
    ("inverted window is refused", MUSIC, {"start_ms": 20000}),
    ("reviewed clears the question", MUSIC, {"reviewed": True}),
    ("keep policy makes ambience native", AMB, {"native_audio_policy": "keep"}),
    ("an attached asset is an import", AMB, {"asset_id": "a1"}),
    ("yue2 is a local-only backend and stays planned", MUSIC, {"backend": "yue2"}),
    ("the old yue2-eval slot maps to yue2", MUSIC, {"backend": "yue2-eval"}),
    ("an unavailable cue moved to yue2 is planned again",
     dict(MUSIC, status="unavailable", backend="yue2-eval"), {"backend": "yue2"}),
    ("a score keeps its line breaks and loses trailing space", MUSIC,
     {"abc": "X:1  \r\nT:\r\nM:4/4\n\n"}),
    ("an empty score clears it", dict(MUSIC, abc="X:1\n"), {"abc": "   "}),
    ("prompt and purpose are cleaned and capped", MUSIC,
     {"prompt": "  low   strings\n pulse  ", "purpose": "x" * 300, "fade_in_ms": 99999}),
    ("unknown keys are dropped; no change keeps history", MUSIC, {"nope": 1, "intensity": 3}),
    ("a numeric string fade truncates", AMB, {"fade_out_ms": "1500.9", "duck": 0}),
    # The Director edits through the same function and is recorded as the editor.
    ("the director's edit makes a derived cue the director's", MUSIC,
     {"intensity": 4}, "director"),
    ("the director's score revision is recorded as its", dict(MUSIC, source="user"),
     {"abc": "X:1\nM:4/4\nL:1/32\nK:Dm\n", "prompt": "reharmonise the bridge"}, "director"),
    # MAX_ATTEMPTS asks for a change before another try: a new score is one (PYLON_CROWN, Undertow EP01)
    ("a revised score restores a spent cue's attempts", dict(MUSIC, attempts=3, backend="yue2"),
     {"abc": "X:1\nM:4/4\nL:1/32\nK:Dm\n"}, "director"),
    ("a fade edit does not", dict(MUSIC, attempts=3), {"fade_in_ms": 500}),
]

MAIN = {"id": "main", "name": "Main", "description": "a rising minor second", "idiom": "",
        "key": "D minor", "bpm": 72, "instrumentation": ["cello"], "motif_abc": None,
        "motif_chords": None, "source": "derived"}
THEME_CASES = [
    ("a new theme with no tempo has none (was: the 30 BPM floor)", [], {"id": "t2", "name": "Second"}),
    ("clearing a tempo clears it", [MAIN], {"id": "main", "bpm": None}),
    ("a numeric-string tempo is clamped to the floor", [MAIN], {"id": "main", "bpm": "12"}),
    ("a tempo above the ceiling is clamped", [MAIN], {"id": "main", "bpm": 300}),
    ("motif and chords are written; bars split on | too", [MAIN],
     {"id": "main", "motif_abc": "A8B8z16|D8F8z16|", "motif_chords": "Gm|Bb"}),
    ("a long motif survives an edit at the create cap", [MAIN],
     {"id": "main", "motif_abc": "A8B8z16|" * 40}),
    ("empty chords clear them", [dict(MAIN, motif_chords=["Gm"])], {"id": "main", "motif_chords": []}),
    ("instrumentation from a comma list", [MAIN], {"id": "main", "instrumentation": "piano, cello , "}),
    ("a theme needs an id", [MAIN], {"name": "no id"}),
    ("the director's theme edit is recorded as its", [MAIN], {"id": "main", "key": "E minor"}, "director"),
]


def build():
    rows = []
    for name, cue, patch, *rest in CASES:
        by = rest[0] if rest else "user"
        got, errors = CS.apply_patch(json.loads(json.dumps(cue)), patch, by=by,
                                     now="2026-09-23T00:00:00Z")
        rows.append({"name": name, "cue": cue, "patch": patch, "by": by,
                     "out": got, "errors": errors})
    return json.dumps(rows, indent=1, sort_keys=True) + "\n"


def _cue(cid, kind, status, backend, attempts=0, **kw):
    return dict({"id": cid, "kind": kind, "status": status, "backend": backend,
                 "attempts": attempts, "start_ms": 0, "end_ms": 20000, "intensity": 3}, **kw)


SHEET = {"themes": [{"id": "main", "key": "D minor", "bpm": 72}], "cues": [
    _cue("mu-planned", "music", "planned", "ace-step"),
    _cue("mu-rendered", "music", "rendered", "ace-step", 1, asset_id="a1"),
    _cue("mu-placed", "music", "placed", "ace-step", 1, asset_id="a2"),
    _cue("mu-failed", "music", "failed", "ace-step", 1),
    _cue("mu-worn", "music", "failed", "ace-step", 3),
    _cue("mu-queued", "music", "queued", "ace-step", 1),
    _cue("mu-yue2", "music", "planned", "yue2"),
    _cue("mu-yue2-done", "music", "rendered", "yue2", 1, asset_id="a3"),
    _cue("mu-m3", "music", "planned", "music3"),
    _cue("mu-import", "music", "planned", "import"),
    _cue("mu-legacy", "music", "unavailable", "yue2-eval"),
    _cue("si-1", "silence", "silent", None, intensity=0),
    _cue("am-native", "ambience", "native", "stable-audio", native_audio_policy="keep"),
    _cue("fx-planned", "sfx", "planned", "stable-audio"),
    _cue("fx-mma", "sfx", "planned", "mmaudio"),
]}
RENDER_CASES = [
    ("a pass with nothing named, on the studio cloud", None, False, False),
    ("a pass with nothing named, on the user's own machine", None, True, False),
    ("retry_failed takes the failed cue back", None, False, True),
    ("named cues re-render what is rendered and say why not the rest",
     ["mu-rendered", "mu-placed", "si-1", "am-native", "mu-worn", "mu-queued", "mu-yue2-done"], False, False),
    ("named YuE2 cues render only where it is local", ["mu-yue2", "mu-yue2-done"], True, False),
]


def build_render():
    rows = []
    for name, ids, local_ok, retry in RENDER_CASES:
        plan = CS.render_plan(json.loads(json.dumps(SHEET)), ids, None, retry_failed=retry,
                              local_ok=local_ok)
        rows.append({"name": name, "cue_ids": ids, "local_ok": local_ok, "retry_failed": retry,
                     "todo": [c["id"] for c in plan["cues"]],
                     "skipped": [c["id"] for c in plan["skipped"]]})
    jobs = {b: be["job"] for b, be in CS.BACKENDS.items()}
    return json.dumps({"sheet": SHEET, "cases": rows, "jobs": jobs}, indent=1, sort_keys=True) + "\n"


def build_themes():
    rows = []
    for name, themes, theme, *rest in THEME_CASES:
        by = rest[0] if rest else "user"
        got, error = CS.upsert_theme(json.loads(json.dumps(themes)), theme, by=by)
        rows.append({"name": name, "themes": themes, "theme": theme, "by": by,
                     "out": got, "error": error})
    return json.dumps(rows, indent=1, sort_keys=True) + "\n"


if __name__ == "__main__":
    for out, text, n in ((OUT, build(), len(CASES)), (THEMES_OUT, build_themes(), len(THEME_CASES)),
                         (RENDER_OUT, build_render(), len(RENDER_CASES))):
        name = os.path.basename(out)
        if "--check" in sys.argv:
            cur = open(out).read() if os.path.exists(out) else ""
            if cur != text:
                sys.exit(f"{name} is stale — run scripts/gen_cue_patch_golden.py")
            print(f"{name} current")
        else:
            open(out, "w").write(text)
            print(f"wrote {out} ({n} cases)")
