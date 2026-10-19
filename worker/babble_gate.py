"""Dip a cut's stray speech on its Dialogue lane (research/maestro2/
audio-voice.md §5.10, item #10 — the half that acts).

The take review measures where a take's stray speech is and writes the dip
windows on its review (`metrics.babble.spans_ms`, the take's own clock — see
reviewer/babble.py, which also holds the rules that keep a dip off a scripted
line). This turns those windows into an edit: each Dialogue-lane clip that
plays such a take is split into pieces, the pieces holding stray speech drop
`gate_db` (-24 dB), and every edge where the gain changes fades 80 ms — so the
room survives faintly and nothing clicks. It is the edit Undertow EP01 v2 made
by hand with an episode script, built from primitives BOTH engines already
play (`gain_db` and the audio `fade` op, mix.ts / mix.py), so the preview and
the delivered file cannot disagree about it. Lane automation is not used: the
editor caps a lane at 64 points and an episode's dips need more than that.

Four rules:
  * a clip is gated against the review of the take it PLAYS (its asset), not
    its block's active take — spans measured on one take and cut out of
    another dip the wrong words (the episode learned this on b35 and b55);
  * a reversed clip is left alone and said so: its source runs backwards;
  * a clip this module already split is never split again — the cue sheet
    records every split (`mix.gate[timeline_id]`), and a clip whose take has
    changed since is REPORTED, not re-cut;
  * normal audio shorter than `MIN_PIECE_MS` between two dips, or at either
    end of the clip, is folded into the dip: a sliver of sound is a click.

Pure: `plan` reads the cut and the gates and returns what to write; the cue
sheet handler (handlers/cues.py `gate`) writes it.
"""
import cue_sheet as CS

MIN_PIECE_MS = 200
# What a piece keeps of the clip it was cut from, and what each piece sets.
PIECE_KEYS = ("t_start_ms", "duration_ms", "in_ms", "out_ms", "gain_db", "ops")


def _fade(ops):
    for op in ops or []:
        if isinstance(op, dict) and op.get("op") == "fade":
            return max(0, int(op.get("in_ms") or 0)), max(0, int(op.get("out_ms") or 0))
    return 0, 0


def split_clip(clip, spans_ms, *, rate=1.0, gate_db=-24.0, fade_ms=80):
    """One dialogue clip -> the pieces it becomes, in order, or [] when no
    span falls inside the source window it plays. `spans_ms` are on the take's
    clock. Each piece carries PIECE_KEYS plus `gated`; the clip's own ops ride
    on every piece (its fade becomes the first piece's fade-in and the last
    piece's fade-out) and the pieces tile the clip exactly. Pure."""
    t0, dur = int(clip.get("t_start_ms") or 0), int(clip.get("duration_ms") or 0)
    in0 = int(clip.get("in_ms") or 0)
    in1 = in0 + int(round(dur * rate))
    base = float(clip.get("gain_db") or 0.0)
    cut = sorted([max(int(s), in0), min(int(e), in1)] for s, e in spans_ms or []
                 if min(int(e), in1) > max(int(s), in0))
    if not cut or dur <= 0:
        return []
    merged = []
    for s, e in cut:
        if merged and s - merged[-1][1] < MIN_PIECE_MS:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    if merged[0][0] - in0 < MIN_PIECE_MS:
        merged[0][0] = in0
    if in1 - merged[-1][1] < MIN_PIECE_MS:
        merged[-1][1] = in1
    bounds, pos = [], in0
    for s, e in merged:
        if s > pos:
            bounds.append((pos, s, False))
        bounds.append((s, e, True))
        pos = e
    if pos < in1:
        bounds.append((pos, in1, False))
    keep = [dict(op) for op in clip.get("ops") or []
            if isinstance(op, dict) and op.get("op") != "fade"]
    fin, fout = _fade(clip.get("ops"))
    last = len(bounds) - 1
    pieces = []
    for i, (a, b, gated) in enumerate(bounds):
        fade = {"op": "fade", "in_ms": fin if i == 0 else fade_ms,
                "out_ms": fout if i == last else fade_ms}
        pieces.append({"t_start_ms": t0 + int(round((a - in0) / rate)),
                       "duration_ms": int(round((b - a) / rate)),
                       "in_ms": a, "out_ms": b,
                       "gain_db": round(base + (gate_db if gated else 0.0), 1),
                       "gated": gated,
                       "ops": keep + ([fade] if fade["in_ms"] or fade["out_ms"] else [])})
    # rounding must not open a gap or an overlap: the pieces tile the clip
    for p, q in zip(pieces, pieces[1:]):
        p["duration_ms"] = q["t_start_ms"] - p["t_start_ms"]
    pieces[-1]["duration_ms"] = t0 + dur - pieces[-1]["t_start_ms"]
    return pieces


def sig(spans_ms):
    """A short, stable name for a set of dip windows."""
    return ";".join("%d-%d" % (int(a), int(b)) for a, b in spans_ms or [])


def plan(cut, gates, record=None):
    """-> {split: [{clip_id, asset_id, sig, words, pieces}], skipped:
    [{clip_id, why}], notes: [str]} for the cut's Dialogue lanes.

    cut:    {tracks, clips, assets} (handlers/cues.build_cut)
    gates:  {asset_id: {spans_ms, gate_db?, fade_ms?, words?}} — from the
            reviews of the takes the clips play
    record: {clip_id: {asset_id, sig, pieces: [clip ids]}} — what this module
            already split on this timeline"""
    tracks = cut.get("tracks") or []
    clips = cut.get("clips") or []
    assets = cut.get("assets") or {}
    record = record or {}
    lanes = {t["id"] for t in tracks
             if t.get("kind") == "audio" and CS.lane_role(t, clips, assets) == "dialogue"}
    done = {}
    for orig, r in record.items():
        for cid in [orig] + list((r or {}).get("pieces") or []):
            done[cid] = (orig, r or {})
    out = {"split": [], "skipped": [], "notes": []}
    for c in sorted(clips, key=lambda c: int(c.get("t_start_ms") or 0)):
        if c.get("track_id") not in lanes:
            continue
        g = gates.get(c.get("asset_id"))
        if c.get("id") in done:
            orig, r = done[c["id"]]
            if c.get("asset_id") != r.get("asset_id") and c["id"] == orig:
                out["skipped"].append({"clip_id": c["id"], "why": "gated against an earlier "
                                       "take — it plays another take now; rebuild its dialogue "
                                       "clip to gate it again"})
            continue
        if not g or not g.get("spans_ms"):
            continue
        rate, rev = CS.picture_rate(c)
        if rev:
            out["skipped"].append({"clip_id": c.get("id"),
                                   "why": "reversed — its source runs backwards; dip it by hand"})
            continue
        pieces = split_clip(c, g["spans_ms"], rate=rate, gate_db=g.get("gate_db", -24.0),
                            fade_ms=g.get("fade_ms", 80))
        if not pieces:
            continue
        out["split"].append({"clip_id": c.get("id"), "asset_id": c.get("asset_id"),
                             "sig": sig(g["spans_ms"]), "words": g.get("words") or "",
                             "pieces": pieces})
    if out["split"]:
        n = sum(sum(1 for p in s["pieces"] if p["gated"]) for s in out["split"])
        out["notes"].append("%d dialogue clip(s) split around %d dip(s) of stray speech"
                            % (len(out["split"]), n))
    return out
