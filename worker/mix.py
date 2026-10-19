"""The mix: which timeline tracks are audible, and how loud, over time.

The Python twin of `src/lib/mix.ts`. The preview player answers these
questions in the browser and this answers them for the render; if the two
disagree the preview is a lie about the finished file, and nothing on screen
says so. Pure functions, tested by worker/tests/test_mix.py against the same
cases as src/lib/mix.test.ts.

Automation is a list of ``{"t_ms": int, "gain_db": float}`` in TIMELINE time,
piecewise-linear between points and flat outside them, and it REPLACES the
lane fader when it has any points.
"""

import audio_fx

AUTO_MIN_DB = -30.0
AUTO_MAX_DB = 6.0


def _num(v, default=0.0):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    return f if f == f and abs(f) != float("inf") else default   # NaN/inf out


def clamp_db(db):
    return max(AUTO_MIN_DB, min(AUTO_MAX_DB, _num(db)))


def linear_gain(db):
    """dB -> linear multiplier. The bottom of the range IS silence: -inf has
    no slider position, so the browser and ffmpeg both treat it as 0."""
    d = _num(db)
    if d <= AUTO_MIN_DB:
        return 0.0
    return 10.0 ** (d / 20.0)


def sort_points(points):
    pts = []
    for p in (points or []):
        if not isinstance(p, dict):
            continue
        if "t_ms" not in p or "gain_db" not in p:
            continue
        pts.append({"t_ms": _num(p.get("t_ms")), "gain_db": _num(p.get("gain_db"))})
    return sorted(pts, key=lambda p: p["t_ms"])


def gain_at_ms(points, ms, fallback_db=0.0):
    pts = sort_points(points)
    if not pts:
        return _num(fallback_db)
    if ms <= pts[0]["t_ms"]:
        return pts[0]["gain_db"]
    if ms >= pts[-1]["t_ms"]:
        return pts[-1]["gain_db"]
    for i in range(1, len(pts)):
        a, b = pts[i - 1], pts[i]
        if ms <= b["t_ms"]:
            span = b["t_ms"] - a["t_ms"]
            if span <= 0:
                return b["gain_db"]
            return a["gain_db"] + (b["gain_db"] - a["gain_db"]) * (ms - a["t_ms"]) / span
    return pts[-1]["gain_db"]


def solo_active(tracks):
    """Solo is global: it answers "let me hear just this", so it has to reach
    the video lanes' baked audio as well as the other audio lanes."""
    return any(t.get("solo") for t in (tracks or []))


def is_audible(track, tracks):
    """Mute wins over the lane's own solo — the only reading that lets you
    solo a group and still drop one member."""
    if not track:
        return False
    if track.get("muted"):
        return False
    return (not solo_active(tracks)) or bool(track.get("solo"))


def audible_tracks(tracks, kind=None):
    return [t for t in (tracks or [])
            if (kind is None or t.get("kind") == kind) and is_audible(t, tracks)]


def track_points(track):
    return sort_points((track or {}).get("automation") or [])


def track_gain_db_at(track, ms):
    pts = track_points(track)
    base = _num((track or {}).get("gain_db"))
    return gain_at_ms(pts, ms, base) if pts else base


def volume_filter(track, clip_gain_db=0.0, *, offset_ms=0):
    """The ffmpeg `volume` filter for one audio clip on `track`.

    Applied AFTER `adelay`, so the filter's `t` is timeline seconds and the
    automation's own timebase needs no shifting. Without automation this is
    the constant the renderer always used; with it, one nested expression
    evaluated per frame.

    `offset_ms` shifts the curve for a piece of media that is NOT at timeline
    zero after delay (unused today — adelay puts every clip on the timeline
    clock — but the parameter is what makes that assumption explicit).
    """
    pts = track_points(track)
    gain = _num(clip_gain_db)
    if not pts:
        return "volume=%.4fdB" % (_num((track or {}).get("gain_db")) + gain)
    expr = _volume_expr(pts, gain, offset_ms=offset_ms)
    return "volume=volume='%s':eval=frame" % expr


def clip_fade(clip):
    """-> (in_ms, out_ms) of an AUDIO clip's `{op: "fade"}` op, clamped so the
    two ramps never overlap past the clip's own length (scaled down together,
    keeping their ratio). Twin of src/lib/mix.ts `clipFade`.

    A fade is an op on the clip rather than a lane automation curve because it
    belongs to the piece of sound — moving the clip moves its fade — and a cue
    sheet places many clips on one lane whose automation is the ducking.
    """
    fi = fo = 0
    for op in (clip or {}).get("ops") or []:
        if isinstance(op, dict) and op.get("op") == "fade":
            fi = max(0, int(_num(op.get("in_ms"))))
            fo = max(0, int(_num(op.get("out_ms"))))
    dur = max(0, int(_num((clip or {}).get("duration_ms"))))
    if dur and fi + fo > dur:
        k = dur / float(fi + fo)
        fi, fo = int(fi * k), int(fo * k)
    return fi, fo


def fade_filters(clip):
    """The clip's fade as ffmpeg `afade` filters on the CLIP's own clock —
    placed after `asetpts` and before `adelay`, so t=0 is the clip's first
    sample. `afade`'s default curve (tri) is a LINEAR amplitude ramp, which is
    exactly what `fadeGainAt` multiplies into the preview's element volume."""
    fi, fo = clip_fade(clip)
    dur = max(0, int(_num((clip or {}).get("duration_ms"))))
    out = []
    if fi > 0:
        out.append("afade=t=in:st=0:d=%.3f" % (fi / 1000.0))
    if fo > 0 and dur:
        out.append("afade=t=out:st=%.3f:d=%.3f" % (max(0, dur - fo) / 1000.0, fo / 1000.0))
    return out


def fade_gain_at(clip, ms):
    """The fade's linear multiplier at TIMELINE `ms` (1 outside the ramps).
    Used by tests to pin the twin; the render uses `fade_filters`."""
    fi, fo = clip_fade(clip)
    t0 = int(_num((clip or {}).get("t_start_ms")))
    dur = max(0, int(_num((clip or {}).get("duration_ms"))))
    x = ms - t0
    if x < 0 or (dur and x > dur):
        return 0.0
    g = 1.0
    if fi > 0 and x < fi:
        g = min(g, x / float(fi))
    if fo > 0 and dur and x > dur - fo:
        g = min(g, max(0.0, (dur - x) / float(fo)))
    return g


#: Which stem a lane feeds when it does not say (COSTU-59). A VIDEO lane is
#: the picture's own sound — H3 renders dialogue with its room, so it is the
#: dialogue stem; anything unrecognised is effects, the stem a mix engineer
#: would look in for a sound nobody labelled.
STEM_WORDS = (("music", ("music", "score", "song", "theme")),
              ("dialogue", ("dialogue", "dialog", "voice", "vo", "adr")),
              ("effects", ("sfx", "fx", "foley", "ambience", "ambient", "effects",
                           "room", "atmos")))
STEMS = ("dialogue", "music", "effects")


# THE MASTER'S CEILING: -1 dBTP (audio-voice.md §5.6). The final sum had no
# limiter at all, so its peak was whatever the lanes happened to add up to —
# Undertow's master measured -0.6 dBTP with the score at its old, too-quiet
# level, and every dB the score gains (the level fixes around it) is headroom
# it takes. Oversampled 4x so a SAMPLE-peak limiter holds TRUE peak. `level=0`
# is load-bearing: alimiter's auto-level (on by default) divides by `limit`
# afterwards, which puts the gain it removed straight back — `limit=0.5` alone
# measured +6 dB LOUDER, no ceiling at all. Measured on the pod's ffmpeg 4.4.2:
# a +1.8 dBFS tone comes out at -1.0 dBTP, integrated loudness of normal
# programme untouched. Stems stay unlimited (they are the parts, not the file).
#
# AND THE LOOKAHEAD IS TAKEN BACK OFF. alimiter delays its output by `attack`
# (5 ms: 960 samples at the 4x rate), and ffmpeg 4.4 — the pod's — has no
# `latency` option to compensate, so the capped master played 5 ms behind its
# own picture and its own stems: EP01 v2's export check found D+M+E matching
# the master only at a -5 ms lag (-0.10 correlation at zero; v1's uncapped
# master 0.99997). The trim drops the lookahead from the head and the pad puts
# the same count back on the tail, so an impulse lands on its own sample and
# the master keeps its input's exact length (test_master_limiter_ffmpeg.py).
MASTER_TP_DB = -1.0
MASTER_ATTACK_MS = 5
_LOOKAHEAD = 192000 * MASTER_ATTACK_MS // 1000
MASTER_LIMITER = ("aresample=192000,alimiter=limit=%.6f:attack=%d:release=50:level=0,"
                  "atrim=start_sample=%d,asetpts=PTS-STARTPTS,apad=pad_len=%d,"
                  "aresample=48000" % (10 ** (MASTER_TP_DB / 20.0), MASTER_ATTACK_MS,
                                       _LOOKAHEAD, _LOOKAHEAD))


def stem_of(track):
    t = track or {}
    s = str(t.get("stem") or "").lower()
    if s in STEMS:
        return s
    if t.get("kind") == "video":
        return "dialogue"
    name = str(t.get("name") or "").lower()
    words = set(w for w in __import__("re").split(r"[^a-z0-9]+", name) if w)
    for stem, keys in STEM_WORDS:
        if words & set(keys):
            return stem
    return "effects"


def stem_graphs(base_mix, fparts, amaps, roles, *, has_base=False):
    """-> {stem: filtergraph or None}. Every graph carries ALL the clip and
    bus fragments (so each clip is processed exactly as in the master) and
    sums only its own stem's labels into `[stem]`; every other label goes to
    `anullsink`, because ffmpeg refuses a filtergraph with an unconnected
    output. None = the stem has no sources (a silent track is written).
    Each graph ends in `apad`: the caller bounds it with `-t` to the timeline."""
    out = {}
    for stem in STEMS:
        mine = [l for l, r in zip(amaps, roles) if r == stem]
        use_base = has_base and stem == "dialogue"
        others = [l for l, r in zip(amaps, roles) if r != stem]
        if not mine and not use_base:
            out[stem] = None
            continue
        g = []
        if base_mix:
            g.append(base_mix)
        g.extend(fparts)
        if base_mix and not use_base:
            others = ["[a0]"] + others
        for i, l in enumerate(others):
            g.append(f"{l}anullsink")
        srcs = ("[a0]" if use_base else "") + "".join(mine)
        n = len(mine) + (1 if use_base else 0)
        # `apad` because a stem ENDS where its last source does: the caller's `-t` can
        # cut a stem to the timeline but cannot lengthen one, and EP01 v2's effects stem
        # (cues only at 7:02-9:48 of a 21:44 cut) came out 587 s long (COSTU-59). Every
        # stem is the cut's length, so the three line up at zero in any editor. The
        # caller MUST bound the output (-t), or this pads forever.
        g.append(f"{srcs}amix=inputs={n}:normalize=0:duration=longest,apad[stem]")
        out[stem] = ";".join(g)
    return out


def lane_bus(track, labels, out_label):
    """-> the filtergraph fragment that sums one lane through its own rack, or
    None when the lane has no rack and its clips go straight to the mix.

    Render-only, like `volume_filter` above — the preview builds the same stage
    as Web Audio nodes (`src/lib/audioGraph.ts`), where a bus is a GainNode and
    needs no string. What both halves must agree on is the ORDER, which is the
    reason this is one function rather than four lines inside the renderer:

        clips (each already carrying its own inserts and its own gain)
          -> sum -> pad -> the LANE's inserts -> the lane fader/automation

    Two of those are easy to get backwards and silent when wrong:

      - The fader is LAST. Console order, and the only order in which a lane
        compressor hears the lane instead of the fader. It is free to move:
        gain is linear and distributes over a sum, so this computes exactly
        what the per-clip form computed, which is why a lane with no rack can
        keep that form untouched.
      - The PAD comes before the inserts. A reverb or an echo goes on making
        sound after its input stops and an ffmpeg stream ends where its last
        clip does, so without it the tail is cut at the last clip. The final
        mix takes its length from the video and trims the pad back off.
    """
    fx = audio_fx.filters((track or {}).get("audio_fx"))
    if not fx or not labels:
        return None
    steps = []
    if len(labels) > 1:
        # `longest`, not `first`: a lane's later clips must not be truncated by
        # whichever one happens to end soonest.
        steps.append("amix=inputs=%d:normalize=0:duration=longest" % len(labels))
    tail = audio_fx.tail_ms((track or {}).get("audio_fx"))
    if tail > 0:
        steps.append("apad=pad_dur=%.3f" % (tail / 1000.0))
    steps.extend(fx)
    steps.append(volume_filter(track))
    return "%s%s%s" % ("".join(labels), ",".join(steps), out_label)


def _lin(db):
    return linear_gain(db)


def _volume_expr(points, clip_gain_db=0.0, *, offset_ms=0):
    """Piecewise-linear automation as one ffmpeg expression in LINEAR gain.

    Interpolating in dB and converting per segment endpoint would be more
    correct to the ear, but ffmpeg's expression language has no log10 on the
    literal we need it for; interpolating the linear values between converted
    endpoints matches what the browser's <audio>.volume does frame to frame,
    which is the parity that actually matters here.
    """
    pts = sort_points(points)
    lin = [(max(0.0, (p["t_ms"] - offset_ms) / 1000.0), _lin(p["gain_db"] + clip_gain_db))
           for p in pts]
    if len(lin) == 1:
        return "%.6f" % lin[0][1]
    expr = "%.6f" % lin[-1][1]          # after the last point: hold
    for i in range(len(lin) - 1, 0, -1):
        t0, g0 = lin[i - 1]
        t1, g1 = lin[i]
        span = t1 - t0
        if span <= 0:
            seg = "%.6f" % g1
        elif abs(g1 - g0) < 1e-9:
            seg = "%.6f" % g0
        else:
            seg = "(%.6f+(%.6f)*(t-%.6f))" % (g0, (g1 - g0) / span, t0)
        expr = "if(lt(t,%.6f),%s,%s)" % (t1, seg, expr)
    # before the first point: hold the first value
    return "if(lt(t,%.6f),%.6f,%s)" % (lin[0][0], lin[0][1], expr)


def eval_volume_expr(expr, t):
    """Evaluate what `_volume_expr` produced, for tests. Not used at render
    time — ffmpeg is the evaluator there — but a filter string nobody can read
    back is a filter string nobody can check."""
    expr = expr.strip()
    if not expr.startswith("if("):
        return float(expr)
    # if(lt(t,T),A,B) — split on the top-level commas of the outer call
    inner = expr[3:-1]
    parts, depth, cur = [], 0, ""
    for ch in inner:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if ch == "," and depth == 0:
            parts.append(cur)
            cur = ""
        else:
            cur += ch
    parts.append(cur)
    cond, a, b = parts
    thresh = float(cond[cond.index(",") + 1:-1])
    if t < thresh:
        return _eval_seg(a, t)
    return eval_volume_expr(b, t)


def _eval_seg(seg, t):
    seg = seg.strip()
    if seg.startswith("if("):
        return eval_volume_expr(seg, t)
    if not seg.startswith("("):
        return float(seg)
    body = seg[1:-1]                       # g0+(slope)*(t-t0)
    g0, rest = body.split("+(", 1)
    slope, rest = rest.split(")*(t-", 1)
    t0 = rest[:-1]
    return float(g0) + float(slope) * (t - float(t0))
