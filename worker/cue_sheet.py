"""The episode's CUE SHEET — music, ambience, effects and intentional silence,
timed to the scenes on the PLAN clock and resolved against the current CUT.

Why a sheet and not "one score under the whole film". `score_mix` already
plays ONE generated track under the assembled cut with a per-scene gain
envelope; that is a bed, not a score. A sound department works from a cue
sheet: every cue has a scene, a purpose, a theme, a length it has to hit, an
in and an out, and a decision about the sound the picture already carries. So
the composer's per-scene cues (`storyboards.audio_meta.score.cues`) become
editable CUES here, each rendered at its OWN exact length (ACE-Step takes a
duration and typed BPM/key; Stable Audio takes exact seconds) and laid on the
timeline as clips a person can move, trim, fade and mute.

Where it lives: `storyboards.audio_meta.cue_sheet`. That column is MERGED by
everything that writes it (`handlers/music._attach` included), so the sheet
survives a master track landing beside it.

THE TWO CLOCKS. A cue is anchored to the PLAN (scene/beat windows, which is
what the writer and the composer decided) and RESOLVED against the CUT (the
timeline clips of the blocks, which is what an editor decided). They disagree
the moment anyone trims a block, drops one, or re-orders scenes — so both are
stored, and a re-derivation after picture changes REMAPS a cue through its
anchor instead of discarding it. A cue somebody edited or locked is never
overwritten by a derivation; when its anchor no longer makes sense it is
flagged `needs_review` rather than silently moved or dropped.

INTENTIONAL SILENCE IS A CUE (`kind: silence`). "No music here" is a decision
the composer makes on purpose, and a sheet that only listed sounds would read
a withheld scene as a forgotten one.

THE PICTURE ALREADY HAS SOUND. H3 blocks render native audio — dialogue plus
diegetic sound — with `non_diegetic_music: N/A`, so music is always added at
assembly while ambience and effects usually are NOT: the take already carries
them. `native_audio_policy` says, per cue, what happens to that layer:
`keep` (the take carries it; nothing is generated), `sweeten` (generate and
layer under the take), `replace` (re-score the block's own take from its
picture — offered only where the block has no dialogue, because the native
stream carries the words in the same track). Placing a `keep` cue anyway is
the doubling `check_mix` exists to report.

Pure: no I/O, no clock — `now` is passed in. The JS twin is
director/cue_sheet.js, pinned by the golden fixture
scripts/gen_cue_sheet_golden.py writes and director/cue_sheet.test.mjs reads.
Everything here is written so the twin can be a transcription: integer
milliseconds, one rounding helper (`_r`, which is JS's Math.round), no
Python-only ordering tricks.
"""

import math
import re

VERSION = 1

KINDS = ("music", "ambience", "sfx", "silence")
TRANSITIONS = ("cut", "crossfade", "ring_out")
POLICIES = ("keep", "sweeten", "replace")
STATUSES = ("planned", "native", "queued", "rendered", "placed", "failed",
            "unavailable", "silent")
SOURCES = ("derived", "user", "director")
MAX_INTENSITY = 5

# The composer's 0-5 as dB against the kind's bed level — the same table
# `score_mix` mixes the single-track score with, so a cue at 3 sits where the
# whole-film bed always sat and 0 is out, not quiet.
INTENSITY_DB = {0: -60.0, 1: -6.0, 2: -3.0, 3: 0.0, 4: 2.0, 5: 4.0}

# What each backend can be asked for. `max_ms` is the model_map ceiling
# (infra/model_map.aws.json `max_seconds`); `exact` is whether the render comes
# back at the length asked for — ACE-Step and Stable Audio take the number,
# Music 3's planner treats it as a ceiling and may finish under.
BACKENDS = {
    "ace-step": {"kinds": ["music"], "job": "music_gen", "model_key": "acestep-1.5",
                 "max_ms": 300000, "min_ms": 5000, "exact": True, "production": True},
    "music3": {"kinds": ["music"], "job": "music_gen", "model_key": "minimax-music3",
               "max_ms": 360000, "min_ms": 5000, "exact": False, "production": True},
    "stable-audio": {"kinds": ["ambience", "sfx"], "job": "sfx_gen",
                     "model_key": "stable-audio-3-medium",
                     "max_ms": 380000, "min_ms": 1000, "exact": True, "production": True},
    "mmaudio": {"kinds": ["ambience", "sfx"], "job": "v2a_gen",
                "model_key": "mmaudio-large-44k-v2",
                "max_ms": 30000, "min_ms": 1000, "exact": False, "production": True},
    # YuE2 was LOCAL ONLY from 2026-09-24 (CC BY-NC weights, no commercial
    # licence). The studio has held one since 2026-10-20, so the cloud renders it
    # too. It renders a SCORE (yue2_score composes one per cue from the theme's
    # motif), which is what makes a recurring theme checkable across cues.
    # `local_only` is still the one switch for a backend whose licence keeps it
    # off the cloud: set it here and on the model_map entries together.
    # `prefers_local`: a desktop that can render it (`local_ok`) claims it rather
    # than queueing for the pod — the behaviour it had while it was local-only.
    "yue2": {"kinds": ["music"], "job": "music_gen", "model_key": "yue2-3b",
             "max_ms": 360000, "min_ms": 8000, "exact": False, "production": True,
             "prefers_local": True},
    # A recording the user brings: nothing to generate, only an asset to attach.
    "import": {"kinds": ["music", "ambience", "sfx"], "job": None, "model_key": None,
               "max_ms": 0, "min_ms": 0, "exact": True, "production": True},
}
BACKEND_IDS = ("ace-step", "music3", "stable-audio", "mmaudio", "yue2", "import")
# A sheet written before YuE2 could render names its placeholder slot this way.
LEGACY_BACKENDS = {"yue2-eval": "yue2"}
DEFAULT_BACKEND = {"music": "ace-step", "ambience": "stable-audio", "sfx": "stable-audio"}

# ACE-STEP WRITES AN ENDING BEFORE THE LENGTH IT IS ASKED FOR, and the rest of
# the file is silence. Measured on Undertow's cold-open cue (43.6 s asked, one
# variable per arm, 2026-09-23): the music stopped at 29.2 s with the original
# tags, 33.5 s on another seed and 38.5 s with mood + production tags — 67-88%
# of the request. `exact` still holds (the FILE is the length asked for); the
# MUSIC is not. So a cue renders longer than its window and the placement trims
# it with the cue's own fade-out, which puts the model's ending past the window
# instead of 14 s of dead air inside a scene.
ACE_HEADROOM = 0.35
ACE_HEADROOM_MIN_MS = 4000


def render_ms(backend, window_ms):
    """How long a cue's render is asked to be, for a window (pads included)."""
    be = BACKENDS.get(backend) or {}
    want = _int(window_ms)
    if backend == "ace-step":
        want += max(ACE_HEADROOM_MIN_MS, int(want * ACE_HEADROOM))
    if be.get("max_ms"):
        want = min(be["max_ms"], want)
    return max(_int(be.get("min_ms")), want)


# A RENDERED CUE CAN OPEN ON SILENCE OR BREAK EARLY, and the headroom above is
# what makes that fixable at placement. Measured on Undertow's score
# (2026-09-23, silencedetect at -45 dB for 1.5 s): BARGE_REUNION's render opens
# on 3.3 s of silence and CANAL_CHASE's on 2.4 s — a chase whose first seconds
# are unscored — and DROWNED_LINE_RIDE drops out for 2.6 s five seconds in.
# Every ACE-Step render carries ~35% more music than its window, so placement
# starts the clip AFTER a quiet stretch whenever the music that remains still
# covers the window. A gap no start can avoid (KESSLER_HOLD's 2.1 s at 14.9 s of
# a 58 s render for a 43 s window) stays, as a break in the score. `quiet` is
# measured when a render lands (handlers/cues.land) and keyed to that asset, so
# a re-render is never placed by an older render's silences.
QUIET_DB = -45
QUIET_MIN_MS = 1500
# Start this far inside the quiet stretch so the re-entry's attack survives.
QUIET_PREROLL_MS = 120
# A quiet span reaching this close to the end of the file IS the ending.
TAIL_QUIET_MS = 250
_SILENCE = re.compile(r"silence_(start|end):\s*(-?[\d.]+)")


def quiet_spans(report, asset_ms=None):
    """ffmpeg `silencedetect` stderr -> [[start_ms, end_ms], ...] in order.

    A span still open when the report ends runs to `asset_ms` (a build that
    prints no `silence_end` for a file that ends silent); with no length it is
    dropped rather than guessed."""
    spans, open_at = [], None
    for kind, val in _SILENCE.findall(report or ""):
        ms = max(0, int(round(float(val) * 1000)))
        if kind == "start":
            open_at = ms
        elif open_at is not None:
            if ms > open_at:
                spans.append([open_at, ms])
            open_at = None
    if open_at is not None and _int(asset_ms) > open_at:
        spans.append([open_at, _int(asset_ms)])
    return spans


def audible_end(quiet, asset_ms):
    """Where a render's music stops: the start of a quiet span that runs to
    the end of the file, else the file's length."""
    end = _int(asset_ms)
    for s, e in quiet or []:
        if _int(e) >= _int(asset_ms) - TAIL_QUIET_MS and _int(s) < end:
            end = _int(s)
    return end


def audible_offset(quiet, in_ms, dur, asset_ms):
    """Where in its render a placed cue starts. The earliest offset at or after
    `in_ms` whose `dur` holds no quiet span and ends inside the music; when no
    offset is clean, the one with the least quiet in it (earliest on a tie);
    when nothing fits at all, `in_ms`. -> ms"""
    in_ms, dur = _int(in_ms), _int(dur)
    if not quiet or dur <= 0 or not _int(asset_ms):
        return in_ms
    end = audible_end(quiet, asset_ms)
    gaps = [(_int(s), _int(e)) for s, e in quiet if _int(s) < end]

    def hole(o):
        return sum(max(0, min(e, o + dur) - max(s, o)) for s, e in gaps)

    cands = sorted({in_ms} | {max(in_ms, e - QUIET_PREROLL_MS)
                              for s, e in gaps if e > in_ms})
    fits = [o for o in cands if o + dur <= end]
    if not fits:
        return in_ms
    clean = [o for o in fits if hole(o) <= QUIET_PREROLL_MS]
    if clean:
        return clean[0]
    return min(fits, key=lambda o: (hole(o), o))


def cue_quiet(cue):
    """The measured quiet spans of the render a cue currently points at, or
    None — a measurement of an EARLIER render must not place this one."""
    q = cue.get("quiet") if isinstance(cue.get("quiet"), dict) else None
    if not q or not cue.get("asset_id") or q.get("asset_id") != cue.get("asset_id"):
        return None
    return q.get("spans") or []

# What the engines cannot do, said once so every surface says the same thing.
UNAVAILABLE = {
    "stems": "No backend here renders separate instrument stems; a cue is one "
             "stereo mix. The render's dialogue/music/effects stems are built "
             "from the timeline lanes instead.",
    "hit_points": "No backend takes sync hit-points; a cue is timed by its "
                  "start, length and fades, not by marked hits inside it.",
}

# Fades per kind (in, out). Music breathes in and rings out; an effect is a
# click-free edge.
DEFAULT_FADE = {"music": (1500, 2500), "ambience": (1000, 1000),
                "sfx": (0, 80), "silence": (0, 0)}
CROSSFADE_MS = 2000
RING_OUT_MS = 3000
CUT_FADE_MS = 60
# An effect is an event, not a bed — one beat's worth, capped.
SFX_MAX_MS = 8000
# Two plan windows this far apart still count as adjacent for a crossfade.
ADJACENT_MS = 120
# A rendered cue whose scene changed length by more than this no longer fits.
LEN_TOL_MS = 250
# Past this a cue's history is noise.
HISTORY_KEEP = 12
MAX_ATTEMPTS = 3

# Levels. The reference is where H3 dialogue sits (measured -21..-25 LUFS on
# real takes); each kind is placed a stated number of LU under it — music the
# film-practice 9 LU `score_mix.BED_BELOW_LU` uses, ambience further down,
# effects just under the words. A generated asset's own loudness is measured
# at attach time; until then it is assumed at the level the family delivers
# (ACE-Step/Music 3 measured -11..-14 LUFS).
DIALOGUE_REF_LUFS = -23.0
# MUSIC IS PLACED FOR THE CLEAR AND DUCKED UNDER THE WORDS — so its bed level
# is where it plays when nobody speaks, 3 LU under the dialogue, and the duck
# (DUCK below) takes it the rest of the way under a line. It used to be 9 LU
# under AND ducked a further 9 dB: Undertow EP01 measured the score at a
# median -41.6 dBFS in passages with no speech and -47.3 under it, against
# dialogue at -25 — "the music was too soft", from the owner, in those words.
BELOW_DIALOGUE_LU = {"music": 3.0, "ambience": 15.0, "sfx": 3.0}
# DIALOGUE IS LEVELLED PER CLIP. H3 regenerates each block's sound, and its
# level wanders: Undertow's lines spanned -27..-12 dBFS (b131 sat 9.3 dB under
# the median). Every detached dialogue clip is seated at DIALOGUE_REF_LUFS by
# its take's measured SPEECH loudness (the reviewer's `speech_lufs`, metered
# over the lines the ASR placed — audioqa.speech_loudness), within these
# bounds; a take whose speech was never measured keeps its level.
DIALOGUE_GAIN_MIN, DIALOGUE_GAIN_MAX = -12.0, 12.0
ASSUMED_LUFS = {"music": -13.0, "ambience": -24.0, "sfx": -20.0}
CLIP_GAIN_MIN, CLIP_GAIN_MAX = -30.0, 12.0

# Ducking. Automation lives in [-30, +6] dB and -30 IS silence (src/lib/mix.ts
# AUTO_MIN_DB), and the UI caps a lane at 64 points — past that it is a drawing
# the editor cannot edit point by point, and the renderer compiles every point
# into one nested ffmpeg expression.
DUCK = {"depth_db": 10.0, "ambience_depth_db": 6.0, "attack_ms": 120,
        "release_ms": 400, "hold_ms": 0, "merge_gap_ms": 250, "max_points": 64}
# DUCK TO A TARGET, NOT BY A DEPTH (Maestro review, audio-voice.md §5.5). A
# fixed 10 dB took intensity-1 music from its -32 LUFS clear level to -42 under
# a line — 19 LU under -23 dialogue, i.e. gone — while an intensity-5 cue at
# -22 kept only 13 LU of room. Under speech every music cue now lands at
# DIALOGUE_REF_LUFS - UNDER_SPEECH_LU (-35 LUFS): the depth is how far its own
# clear level sits above that, 3 dB at intensity 1 up to 13 dB at 5, capped.
UNDER_SPEECH_LU = 12.0
DUCK_DEPTH_MAX = 15.0
AUTO_MIN_DB, AUTO_MAX_DB = -30.0, 6.0

# Speech estimate when nothing measured it: H3's speaking pace, the same
# 2 words/s `storyplan.WORDS_PER_SEC` floors dialogue shots with.
WORDS_PER_SEC = 2.0
SPEECH_LEAD_MS = 250
# An ESTIMATE is padded at its tail (a measured span never is). H3 is measured
# starting lines late and running them long (dialogue_synth.LATE_START_MS), and
# of the two ways an estimated duck can be wrong, releasing while a character
# is still talking is the audible one; holding a beat too long is not.
SPEECH_TAIL_MS = 500
# H3 renders at a fixed 24 fps (h3_timing.FPS) and is the only family that
# stages dialogue as audio references, so a block's `trim.warmup_f` is H3's.
RENDER_FPS = 24

ROLES = ("dialogue", "music", "ambience", "sfx")
LANE_NAME = {"dialogue": "Dialogue", "music": "Music", "ambience": "Ambience", "sfx": "SFX"}
KIND_ROLE = {"music": "music", "ambience": "ambience", "sfx": "sfx"}
# Words that name a lane's job. Token match (not substring) so "fdx-temp"
# does not read as dialogue; trailing digits dropped so "Music 2" is music.
ROLE_WORDS = {
    "dialogue": ("dialogue", "dialog", "dx", "voice", "vo", "speech", "dia"),
    "music": ("music", "score", "mx", "song", "theme"),
    "ambience": ("ambience", "ambient", "amb", "atmos", "atmosphere", "room",
                 "roomtone", "bg"),
    "sfx": ("sfx", "fx", "foley", "effects", "effect"),
}
HINT_ROLE = {"music": "music", "sfx": "sfx", "v2a": "sfx", "dialogue_spine": "dialogue",
             "ambience": "ambience"}
# Render stems: dialogue carries the picture's own sound (production audio —
# the words and the room they were spoken in); effects collects every lane
# that is not dialogue or music, unknown ones included.
STEM_OF_ROLE = {"picture": "dialogue", "dialogue": "dialogue", "music": "music",
                "ambience": "effects", "sfx": "effects"}
STEMS = ("dialogue", "music", "effects")

KIND_ORDER = {"music": 0, "silence": 0, "ambience": 1, "sfx": 2}
_WORD = re.compile(r"[\w'’-]+", re.ASCII)
_TOKEN = re.compile(r"[a-z0-9]+")


# ----------------------------------------------------------------- helpers ---

def _r(x):
    """JS Math.round, so the twin rounds the same way at every .5."""
    return int(math.floor(float(x) + 0.5))


def _int(v, default=0):
    if isinstance(v, bool):
        return default
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    if f != f or f in (float("inf"), float("-inf")):
        return default
    return int(f)


def _num(v, default=0.0):
    if isinstance(v, bool):
        return default
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    return default if (f != f or f in (float("inf"), float("-inf"))) else f


def _clamp(v, lo, hi):
    return lo if v < lo else hi if v > hi else v


def _str(v, cap=None):
    s = " ".join(str(v).split()) if v is not None else ""
    return s[:cap] if cap else s


def _slug(v, idx):
    s = _str(v).upper()
    return s if s else "S%d" % (idx + 1)


def _db1(x):
    """A dB value to one decimal — enough for any fader, identical in both
    languages."""
    return _r(float(x) * 10) / 10.0


def fnv1a(text):
    """FNV-1a 32-bit over UTF-8, as 8 hex digits. A signature and a seed that
    the browser computes identically (director/cue_sheet.js `fnv1a`)."""
    h = 0x811c9dc5
    for b in str(text).encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return "%08x" % h


def words(text):
    return len(_WORD.findall(str(text or "")))


def spoken_ms(lines):
    """How long lines take to SAY, without the planner's breath pad."""
    total = 0
    for d in lines or []:
        w = words((d or {}).get("line"))
        if w:
            total += _int(w / WORDS_PER_SEC * 1000)
    return total


# ------------------------------------------------------------- plan clock ---

def plan_clock(scenes, beats_by_scene):
    """Scenes and beats on the storyboard's own clock.

    Beat durations are authoritative — `planner.plan_blocks` reads beats and
    never the scene row — so a scene is as long as its beats, and only a scene
    with no beats falls back to its own `duration_ms`.
    """
    out, t = [], 0
    for i, s in enumerate(sorted(scenes or [], key=lambda x: _int(x.get("idx")))):
        start = t
        blist = []
        bt = t
        for b in sorted(beats_by_scene.get(s.get("id")) or [],
                        key=lambda x: _int(x.get("idx"))):
            d = max(0, _int(b.get("duration_ms")))
            blist.append({"id": b.get("id"), "idx": _int(b.get("idx")),
                          "start_ms": bt, "end_ms": bt + d,
                          "dialogue": b.get("dialogue") or [],
                          "sfx": _str(b.get("sfx")),
                          "meta": b.get("meta") or {}})
            bt += d
        end = bt if blist else t + max(0, _int(s.get("duration_ms")))
        out.append({"id": s.get("id"), "idx": _int(s.get("idx")),
                    "slug": _slug(s.get("slug"), i), "start_ms": start,
                    "end_ms": end, "beats": blist,
                    "purpose": _str((s.get("meta") or {}).get("purpose")
                                    or s.get("scene_prompt"), 180),
                    "environment_id": s.get("environment_id")})
        t = end
    return out


def scene_policies(clock, blocks):
    """slug -> {policy, locked_music, dialogue} from what the blocks RENDER.

    The block is asked, not the project: it is what actually rendered. Native
    H3 generation (the default, including the spine's reference path) carries
    its own ambience and effects -> `keep`. The spine AUDIOLOCK
    (`dialogue_audio: locked`) delivers the recording 1:1 over a -44 LUFS pink
    bed, so the room is thin -> `sweeten` — UNLESS the block lays its own
    effects bed under the lines (`dialogue_bed`, dialogue_bed.py, the default
    dialogue mode): that room is already in the take, and a cue on top of it
    would be a second one -> `keep`. A music video's lock bakes the master in
    -> `locked_music`, which is where a music cue would double.
    """
    by_scene = {}
    for b in blocks or []:
        params = b.get("params") or {}
        locked = b.get("audio_mode") == "locked"
        kind = params.get("locked_kind") or "music"
        spine_lock = locked and kind == "dialogue" and params.get("dialogue_audio") == "locked"
        bedded = spine_lock and str(params.get("dialogue_bed") or "").lower() == "mmaudio"
        for sid in b.get("scene_ids") or []:
            st = by_scene.setdefault(sid, {"sweeten": False, "locked_music": False})
            if spine_lock and not bedded:
                st["sweeten"] = True
            if locked and kind == "music":
                st["locked_music"] = True
    out = {}
    for sc in clock:
        st = by_scene.get(sc["id"]) or {}
        out[sc["slug"]] = {
            "policy": "sweeten" if st.get("sweeten") else "keep",
            "locked_music": bool(st.get("locked_music")),
            "dialogue": any(b["dialogue"] for b in sc["beats"]),
        }
    return out


# --------------------------------------------------------------- the cues ---

def blank_cue(cue_id, kind, *, scene_slug=None, beat_id=None, start_ms=0, end_ms=0,
              source="derived"):
    """Every field a cue carries, defaulted. The shape IS the contract — the
    UI, both director twins and the handlers all read these names."""
    fin, fout = DEFAULT_FADE.get(kind, (0, 0))
    return {
        "id": cue_id, "kind": kind, "scene_slug": scene_slug, "beat_id": beat_id,
        "start_ms": int(start_ms), "end_ms": int(end_ms),
        "edit_start_ms": None, "edit_end_ms": None, "edit_note": None,
        "purpose": "", "theme_id": None, "intensity": 3, "prompt": None,
        "backend": DEFAULT_BACKEND.get(kind), "fade_in_ms": fin, "fade_out_ms": fout,
        "transition": "cut" if kind == "sfx" else "crossfade",
        "duck": kind in ("music", "ambience"),
        "native_audio_policy": "keep",
        "asset_id": None,
        "status": "silent" if kind == "silence" else "planned",
        "source": source, "locked": False, "needs_review": None,
        "anchor": None, "job_id": None, "attempts": 0,
        "provenance": None, "placement": None, "history": [],
    }


def _anchor(scene, beat=None, start_ms=0):
    base = beat["start_ms"] if beat else scene["start_ms"]
    return {"scene_id": scene["id"], "scene_slug": scene["slug"],
            "beat_id": beat["id"] if beat else None,
            "base_ms": base, "offset_ms": int(start_ms) - base}


def derive_themes(score, prev_themes=None):
    """The composer's score bible as THE main theme, plus every theme a person
    or the director added. One theme per recurring idea keeps a recurring cue
    on one caption, one tempo, one key and one seed."""
    score = score or {}
    main = {
        "id": "main", "name": "Main theme",
        "description": _str(score.get("motif") or score.get("arc"), 240),
        "idiom": _str(score.get("idiom"), 80),
        "key": _str(score.get("key_scale"), 24) or None,
        "bpm": _int(score.get("bpm")) or None,
        "instrumentation": [_str(x, 40) for x in (score.get("instruments") or [])
                            if _str(x)][:6],
        "production": _str(score.get("production"), 240) or None,
        "motif_abc": None, "source": "derived",
    }
    out = []
    kept_main = False
    for t in prev_themes or []:
        if not isinstance(t, dict) or not t.get("id"):
            continue
        if t.get("source") == "derived":
            continue
        if t["id"] == "main":
            kept_main = True
        out.append(t)
    if not kept_main:
        out.insert(0, main)
    return out


def derive_speech(clock, spine_lines=None):
    """Where speech sits on the PLAN clock: the spine's recorded lines where a
    spine exists (it is ground truth), an estimate from the words otherwise."""
    spans = []
    if spine_lines:
        for ln in spine_lines:
            t0, t1 = _int(ln.get("t0_ms")), _int(ln.get("t1_ms"))
            if t1 > t0:
                spans.append({"t0_ms": t0, "t1_ms": t1,
                              "speaker": _str(ln.get("speaker"), 60) or None,
                              "beat_id": ln.get("beat_id"), "source": "spine"})
        return sorted(spans, key=lambda s: (s["t0_ms"], s["t1_ms"]))
    for sc in clock:
        for b in sc["beats"]:
            est = estimate_speech(b)
            if est:
                spans.append({"t0_ms": est[0], "t1_ms": est[1], "speaker": est[2],
                              "beat_id": b["id"], "source": "estimate"})
    return spans


def estimate_speech(beat):
    """(t0, t1, speaker) on the PLAN clock for a beat's lines when nothing
    measured them, or None. Lead-in, then the words at H3's pace, then the
    estimate's tail margin — clipped to the beat, because a shot does not
    speak past its own cut."""
    ms = spoken_ms(beat.get("dialogue"))
    if not ms:
        return None
    t0 = _int(beat.get("start_ms")) + SPEECH_LEAD_MS
    t1 = min(_int(beat.get("end_ms")), t0 + ms + SPEECH_TAIL_MS)
    if t1 <= t0:
        return None
    spk = _str(((beat.get("dialogue") or [{}])[0] or {}).get("speaker"), 60) or None
    return t0, t1, spk


def derive(ctx, prev=None, *, now=""):
    """Build (or re-derive) the sheet from the storyboard.

    ctx: {scenes, beats: {scene_id: [...]}, score, environments: {id: {name,
    sound}}, soundscape, blocks, master: {asset_id, locked}|None, spine_lines}

    A re-derivation keeps every cue a person or the director decided and every
    locked cue, remapped through its anchor; a derived cue nobody touched is
    re-derived but keeps its render when it still fits.
    """
    ctx = ctx or {}
    prev = prev or {}
    clock = plan_clock(ctx.get("scenes") or [], ctx.get("beats") or {})
    score = ctx.get("score") or {}
    policies = scene_policies(clock, ctx.get("blocks") or [])
    envs = ctx.get("environments") or {}
    soundscape = _str(ctx.get("soundscape"), 240)
    master = ctx.get("master") or {}
    mv_locked = bool(master.get("locked"))
    score_cues = {}
    for c in score.get("cues") or []:
        slug = _str((c or {}).get("scene")).upper()
        if slug:
            score_cues[slug] = c

    fresh, used = [], set()

    def uid(base):
        n, cid = 2, base
        while cid in used:
            cid = "%s-%d" % (base, n)
            n += 1
        used.add(cid)
        return cid

    for sc in clock:
        slug, pol = sc["slug"], policies[sc["slug"]]
        if not mv_locked:
            sc_cue = score_cues.get(slug) or {}
            inten = _clamp(_int(sc_cue.get("intensity"), 3), 0, MAX_INTENSITY)
            kind = "silence" if inten == 0 else "music"
            c = blank_cue(uid("mu-" + slug), kind, scene_slug=slug,
                          start_ms=sc["start_ms"], end_ms=sc["end_ms"])
            c["purpose"] = _str(sc_cue.get("intent"), 180) or sc["purpose"]
            c["intensity"] = inten
            c["theme_id"] = None if kind == "silence" else "main"
            c["backend"] = None if kind == "silence" else DEFAULT_BACKEND["music"]
            c["anchor"] = _anchor(sc, None, sc["start_ms"])
            fresh.append(c)
        env = envs.get(sc.get("environment_id")) or {}
        desc = _str(env.get("sound"), 180) or soundscape
        if desc and sc["end_ms"] > sc["start_ms"]:
            c = blank_cue(uid("am-" + slug), "ambience", scene_slug=slug,
                          start_ms=sc["start_ms"], end_ms=sc["end_ms"])
            c["purpose"] = desc[:180]
            c["native_audio_policy"] = pol["policy"]
            c["status"] = "native" if pol["policy"] == "keep" else "planned"
            c["anchor"] = _anchor(sc, None, sc["start_ms"])
            fresh.append(c)
        for b in sc["beats"]:
            if not b["sfx"] or b["end_ms"] <= b["start_ms"]:
                continue
            c = blank_cue(uid("fx-" + str(b["id"] or "")[:8]), "sfx", scene_slug=slug,
                          beat_id=b["id"], start_ms=b["start_ms"],
                          end_ms=min(b["end_ms"], b["start_ms"] + SFX_MAX_MS))
            c["purpose"] = b["sfx"][:180]
            c["native_audio_policy"] = pol["policy"]
            c["status"] = "native" if pol["policy"] == "keep" else "planned"
            c["anchor"] = _anchor(sc, b, b["start_ms"])
            fresh.append(c)

    if mv_locked and clock:
        c = blank_cue("mu-MASTER", "music", scene_slug=clock[0]["slug"],
                      start_ms=0, end_ms=clock[-1]["end_ms"])
        c["purpose"] = "the master track this music video is locked to"
        c["backend"] = "import"
        c["asset_id"] = master.get("asset_id")
        c["status"] = "native"
        c["locked"] = True
        c["duck"] = False
        c["theme_id"] = "main"
        c["anchor"] = _anchor(clock[0], None, 0)
        fresh.append(c)

    _default_transitions(fresh)
    cues = merge_cues(prev.get("cues") or [], fresh, clock, now=now)
    total = clock[-1]["end_ms"] if clock else 0
    sheet = {
        "version": VERSION,
        "themes": derive_themes(score, prev.get("themes")),
        "cues": cues,
        "speech": derive_speech(clock, ctx.get("spine_lines")),
        "plan_ms": total,
        "plan_sig": plan_sig(clock),
        "derived_at": now,
        "mix": prev.get("mix") or {},
        "checks": prev.get("checks") or [],
    }
    return sheet


def _default_transitions(cues):
    """Music into music crossfades; music into silence (or the end) rings out
    — a withheld scene should not be entered on a hard stop."""
    music = [c for c in cues if c["kind"] in ("music", "silence") and c["backend"] != "import"]
    for i, c in enumerate(music):
        if c["kind"] != "music":
            continue
        nxt = music[i + 1] if i + 1 < len(music) else None
        if nxt is None or nxt["kind"] == "silence":
            c["transition"] = "ring_out"
        else:
            c["transition"] = "crossfade"


def plan_sig(clock):
    """Changes whenever a scene or beat window moves."""
    parts = []
    for sc in clock:
        parts.append("%s:%d-%d" % (sc["slug"], sc["start_ms"], sc["end_ms"]))
        for b in sc["beats"]:
            parts.append("%s:%d" % (str(b["id"])[:8], b["end_ms"] - b["start_ms"]))
    return fnv1a("|".join(parts))


def _find_scene(clock, anchor):
    anchor = anchor or {}
    for sc in clock:
        if anchor.get("scene_id") and sc["id"] == anchor.get("scene_id"):
            return sc
    for sc in clock:
        if anchor.get("scene_slug") and sc["slug"] == anchor.get("scene_slug"):
            return sc
    return None


def remap_cue(cue, clock, *, now=""):
    """Move a kept cue with its scene (or beat). Never drops it: a cue whose
    anchor is gone keeps its old times and is flagged for a person."""
    c = dict(cue)
    a = c.get("anchor")
    if not a:
        return c
    sc = _find_scene(clock, a)
    if sc is None:
        c["needs_review"] = "its scene (%s) is no longer in the storyboard" % (
            a.get("scene_slug") or "?")
        return c
    beat = None
    if a.get("beat_id"):
        for b in sc["beats"]:
            if b["id"] == a["beat_id"]:
                beat = b
                break
        if beat is None:
            c["needs_review"] = "its beat is no longer in scene %s" % sc["slug"]
    base = beat["start_ms"] if beat else sc["start_ms"]
    length = max(0, _int(c.get("end_ms")) - _int(c.get("start_ms")))
    start = base + _int(a.get("offset_ms"))
    if start >= sc["end_ms"] and sc["end_ms"] > sc["start_ms"]:
        c["needs_review"] = ("scene %s is now shorter than this cue's offset — "
                             "moved to the scene's start" % sc["slug"])
        start = sc["start_ms"]
    if start != _int(c.get("start_ms")):
        c["start_ms"] = start
        c["end_ms"] = start + length
    c["scene_slug"] = sc["slug"]
    c["anchor"] = dict(a, base_ms=base, offset_ms=start - base, scene_slug=sc["slug"])
    return c


def merge_cues(prev_cues, fresh, clock, *, now=""):
    """Re-derivation that never loses a decision.

    - a cue a person or the director decided, or a locked one: KEPT, moved with
      its anchor;
    - a derived cue nobody touched: re-derived, and its render carried over
      when the new window still fits (flagged when it does not);
    - a derived cue whose scene or beat is gone: dropped, unless it has a
      render or a placement — then kept and flagged, because a file someone
      paid for and a clip on the cut are not things to delete in passing.
    """
    by_id = {}
    for p in prev_cues or []:
        if isinstance(p, dict) and p.get("id"):
            by_id[p["id"]] = p
    out, seen = [], set()
    for n in fresh:
        seen.add(n["id"])
        p = by_id.get(n["id"])
        if p is None:
            out.append(n)
            continue
        if p.get("locked") or p.get("source") != "derived":
            out.append(remap_cue(p, clock, now=now))
            continue
        c = dict(n)
        carried = False
        for k in ("asset_id", "job_id", "provenance", "placement", "placements"):
            if p.get(k) is not None:
                c[k] = p[k]
                carried = True
        c["attempts"] = _int(p.get("attempts"))
        c["history"] = list(p.get("history") or [])
        if p.get("status") in ("queued", "rendered", "placed", "failed") \
                and p.get("kind") == n["kind"]:
            c["status"] = p["status"]
        if carried and p.get("asset_id"):
            old_len = _int(p.get("end_ms")) - _int(p.get("start_ms"))
            new_len = c["end_ms"] - c["start_ms"]
            if abs(new_len - old_len) > LEN_TOL_MS:
                c["needs_review"] = ("its scene is now %.1fs; the rendered cue was made "
                                     "for %.1fs — re-render it or accept the fit"
                                     % (new_len / 1000.0, old_len / 1000.0))
            if n["kind"] == "silence" and p.get("kind") == "music":
                c["needs_review"] = ("the composer now scores this scene as silence, "
                                     "but a track was rendered for it")
        out.append(c)
    for p in prev_cues or []:
        if not isinstance(p, dict) or not p.get("id") or p["id"] in seen:
            continue
        if p.get("locked") or p.get("source") != "derived" or p.get("asset_id") \
                or p.get("placement") or p.get("placements"):
            r = remap_cue(p, clock, now=now)
            if p.get("source") == "derived" and not r.get("needs_review"):
                r["needs_review"] = "the storyboard no longer derives this cue"
            out.append(r)
    out.sort(key=lambda c: (_int(c.get("start_ms")), KIND_ORDER.get(c.get("kind"), 9),
                            str(c.get("id"))))
    return out


# ------------------------------------------------------------ edits (cues) ---

EDITABLE = ("kind", "purpose", "theme_id", "intensity", "prompt", "backend",
            "fade_in_ms", "fade_out_ms", "transition", "duck",
            "native_audio_policy", "locked", "start_ms", "end_ms", "asset_id",
            "scene_slug", "reviewed", "abc")
# A cue's own YuE2 score (a person's or the Director's revision). Its line
# breaks ARE the format, so it is never whitespace-collapsed like prose.
ABC_MAX = 16000


def _abc(v):
    s = "" if v is None else str(v)
    s = "\n".join(line.rstrip() for line in s.replace("\r\n", "\n").split("\n")).strip()
    return (s[:ABC_MAX] + "\n") if s else None


def normalize_patch(patch):
    """A caller's edit, made safe: unknown keys dropped, enums checked, numbers
    clamped. Returns (clean, errors)."""
    clean, errors = {}, []
    for k, v in (patch or {}).items():
        if k not in EDITABLE:
            continue
        if k == "kind":
            if v in KINDS:
                clean[k] = v
            else:
                errors.append("kind must be one of %s" % ", ".join(KINDS))
        elif k == "backend":
            v = LEGACY_BACKENDS.get(v, v)
            if v in BACKEND_IDS:
                clean[k] = v
            else:
                errors.append("backend must be one of %s" % ", ".join(BACKEND_IDS))
        elif k == "transition":
            if v in TRANSITIONS:
                clean[k] = v
            else:
                errors.append("transition must be one of %s" % ", ".join(TRANSITIONS))
        elif k == "native_audio_policy":
            if v in POLICIES:
                clean[k] = v
            else:
                errors.append("native_audio_policy must be one of %s" % ", ".join(POLICIES))
        elif k == "intensity":
            clean[k] = _clamp(_int(v, 3), 0, MAX_INTENSITY)
        elif k in ("fade_in_ms", "fade_out_ms"):
            clean[k] = _clamp(_int(v), 0, 30000)
        elif k in ("start_ms", "end_ms"):
            clean[k] = max(0, _int(v))
        elif k in ("duck", "locked", "reviewed"):
            clean[k] = bool(v)
        elif k in ("purpose", "prompt"):
            clean[k] = (_str(v, 600) or None) if k == "prompt" else _str(v, 240)
        elif k in ("theme_id", "asset_id", "scene_slug"):
            clean[k] = _str(v, 80) or None
        elif k == "abc":
            clean[k] = _abc(v)
    return clean, errors


# What a cue's render is MADE from: changing one of these makes the next render a different one.
RENDER_INPUTS = {"abc", "prompt", "backend", "theme_id"}


def apply_patch(cue, patch, *, by="user", now=""):
    """One edit to one cue, with its history. Editing a derived cue makes it
    the editor's (`source`), which is what keeps a later derivation from
    writing over it."""
    clean, errors = normalize_patch(patch)
    if errors:
        return cue, errors
    c = dict(cue)
    changed = {}
    if clean.pop("reviewed", False) and c.get("needs_review"):
        # A person looked and accepts it as it is — the flag was a question.
        changed["needs_review"] = {"from": c["needs_review"], "to": None}
        c["needs_review"] = None
    for k, v in clean.items():
        if c.get(k) != v:
            changed[k] = {"from": c.get(k), "to": v}
            c[k] = v
    if not changed:
        return c, []
    if "start_ms" in changed or "end_ms" in changed:
        if c["end_ms"] <= c["start_ms"]:
            return cue, ["end_ms must be after start_ms"]
        a = c.get("anchor")
        if a:
            c["anchor"] = dict(a, offset_ms=c["start_ms"] - _int(a.get("base_ms")))
    if "kind" in changed:
        if c["kind"] == "silence":
            c["status"] = "silent"
            c["backend"] = None
        elif c.get("status") == "silent":
            c["status"] = "planned"
            c["backend"] = c.get("backend") or DEFAULT_BACKEND.get(c["kind"])
    if "intensity" in changed and c["kind"] in ("music", "silence"):
        # Intensity 0 IS silence — the sheet says so rather than rendering a
        # track at -60 dB.
        if c["intensity"] == 0 and c["kind"] == "music":
            c["kind"] = "silence"
            c["status"] = "silent"
        elif c["intensity"] > 0 and c["kind"] == "silence":
            c["kind"] = "music"
            c["status"] = "planned"
            c["backend"] = c.get("backend") or DEFAULT_BACKEND["music"]
            c["theme_id"] = c.get("theme_id") or "main"
    if "native_audio_policy" in changed and c["kind"] in ("ambience", "sfx"):
        if c["native_audio_policy"] == "keep" and c.get("status") in ("planned",):
            c["status"] = "native"
        elif c["native_audio_policy"] != "keep" and c.get("status") == "native":
            c["status"] = "planned"
    if "asset_id" in changed:
        c["status"] = "rendered" if c.get("asset_id") else "planned"
        if c.get("asset_id") and "backend" not in clean and c.get("backend") != "import":
            c["backend"] = "import"
    if "backend" in changed and c.get("status") == "unavailable":
        c["status"] = "planned"
    if RENDER_INPUTS & set(changed) and _int(c.get("attempts")):
        # MAX_ATTEMPTS says "change something before trying again": a new score, caption, backend or
        # theme IS that change. Without this a cue that used its attempts could never render the
        # Director's revision of it (Undertow EP01, 2026-09-24: PYLON_CROWN at 3 attempts).
        c["attempts"] = 0
    if c.get("source") == "derived":
        c["source"] = by if by in SOURCES else "user"
    c["needs_review"] = None if ("start_ms" in changed or "end_ms" in changed) \
        else c.get("needs_review")
    hist = list(c.get("history") or [])
    hist.append({"at": now, "by": by, "changed": sorted(changed.keys())})
    c["history"] = hist[-HISTORY_KEEP:]
    return c, []


def new_cue(fields, *, by="user", now="", existing_ids=(), anchor=None):
    """A cue a person or the director adds by hand. `anchor` ties it to a
    scene (or beat) so it moves with the picture like a derived one."""
    kind = fields.get("kind") if fields.get("kind") in KINDS else "music"
    base = {"music": "u-mu", "silence": "u-si", "ambience": "u-am", "sfx": "u-fx"}[kind]
    n, cid = 1, "%s-1" % base
    ids = set(existing_ids or ())
    while cid in ids:
        n += 1
        cid = "%s-%d" % (base, n)
    c = blank_cue(cid, kind, source=by if by in SOURCES else "user")
    if kind in ("ambience", "sfx"):
        c["native_audio_policy"] = "sweeten"
        c["status"] = "planned"
    if kind == "music":
        c["theme_id"] = "main"
    if anchor:
        c["anchor"] = dict(anchor)
    c, errors = apply_patch(c, fields, by=by, now=now)
    c["source"] = by if by in SOURCES else "user"
    if c["end_ms"] <= c["start_ms"] and not errors:
        errors = ["a cue needs a window — give start_ms/end_ms or a scene"]
    return c, errors


def _chords(v):
    """A motif's harmony: up to 8 chord names (or romans), one per motif bar."""
    items = v if isinstance(v, list) else str(v or "").replace("|", ",").split(",")
    return [_str(x, 16) for x in items if _str(x)][:8] or None


def _bpm(v):
    """A theme's tempo: 30-220, or None when none is given. Clamping BEFORE the
    None test turned an absent (or cleared) tempo into 30 — the floor — and every
    cue composed from the theme then rendered at 30 BPM instead of the default."""
    b = _int(v)
    return _clamp(b, 30, 220) if b > 0 else None


def upsert_theme(themes, theme, *, by="user"):
    """Add or edit one theme. Returns (themes, error)."""
    theme = theme or {}
    tid = _str(theme.get("id"), 40)
    if not tid:
        return themes, "a theme needs an id"
    out, found = [], False
    for t in themes or []:
        if t.get("id") == tid:
            found = True
            t = dict(t)
            for k in ("name", "description", "idiom", "key"):
                if k in theme:
                    t[k] = _str(theme[k], 240) or None
            if "motif_abc" in theme:
                # the create path's cap — at 240 an edit could cut a motif mid-token
                t["motif_abc"] = _str(theme["motif_abc"], 400) or None
            if "bpm" in theme:
                t["bpm"] = _bpm(theme["bpm"])
            if "motif_chords" in theme:
                t["motif_chords"] = _chords(theme["motif_chords"])
            if "instrumentation" in theme:
                v = theme["instrumentation"]
                items = v if isinstance(v, list) else str(v or "").split(",")
                t["instrumentation"] = [_str(x, 40) for x in items if _str(x)][:6]
            t["source"] = by if by in SOURCES else "user"
        out.append(t)
    if not found:
        items = theme.get("instrumentation") or []
        items = items if isinstance(items, list) else str(items).split(",")
        out.append({"id": tid, "name": _str(theme.get("name"), 80) or tid,
                    "description": _str(theme.get("description"), 240),
                    "idiom": _str(theme.get("idiom"), 80),
                    "key": _str(theme.get("key"), 24) or None,
                    "bpm": _bpm(theme.get("bpm")),
                    "instrumentation": [_str(x, 40) for x in items if _str(x)][:6],
                    "motif_abc": _str(theme.get("motif_abc"), 400) or None,
                    "motif_chords": _chords(theme.get("motif_chords")),
                    "source": by if by in SOURCES else "user"})
    return out, None


# ------------------------------------------------------- edit clock (cut) ---

def picture_rate(clip):
    """A picture clip's playback rate and direction, from its ops."""
    rate, rev = 1.0, False
    for op in clip.get("ops") or []:
        if not isinstance(op, dict):
            continue
        if op.get("op") == "speed":
            rate = max(0.05, _num(op.get("rate"), 1.0))
        elif op.get("op") == "reverse":
            rev = not rev
    return rate, rev


def pictures_of(tracks, clips):
    """The block clips on the cut's base picture lane — the one the renderer
    concatenates (`handle_tl_render` renders `vtracks[0]`)."""
    vt = sorted([t for t in tracks or [] if t.get("kind") == "video"],
                key=lambda t: _int(t.get("idx")))
    if not vt:
        return []
    base = vt[0]["id"]
    out = []
    for c in clips or []:
        if c.get("track_id") != base or not c.get("block_id"):
            continue
        rate, rev = picture_rate(c)
        out.append({"clip_id": c.get("id"), "block_id": c["block_id"],
                    "t_start_ms": _int(c.get("t_start_ms")),
                    "duration_ms": max(0, _int(c.get("duration_ms"))),
                    "in_ms": max(0, _int(c.get("in_ms"))), "rate": rate,
                    "reversed": rev, "asset_id": c.get("asset_id"),
                    "audio_detached": bool(c.get("audio_detached")),
                    "linked_clip_id": c.get("linked_clip_id")})
    out.sort(key=lambda p: p["t_start_ms"])
    return out


def map_range(a, b, pictures, blocks):
    """Plan-clock [a, b) -> the pieces of it on the cut, in edit order."""
    segs = []
    by_id = {bl["id"]: bl for bl in blocks or []}
    for p in pictures:
        bl = by_id.get(p["block_id"])
        if not bl or p["reversed"]:
            continue
        bs, be = _int(bl.get("t_start_ms")), _int(bl.get("t_end_ms"))
        if be <= a or bs >= b:
            continue
        x0, x1 = max(a, bs) - bs, min(b, be) - bs
        src0 = p["in_ms"]
        src1 = p["in_ms"] + p["duration_ms"] * p["rate"]
        s0, s1 = max(x0, src0), min(x1, src1)
        if s1 - s0 <= 0:
            continue
        e0 = p["t_start_ms"] + (s0 - src0) / p["rate"]
        e1 = p["t_start_ms"] + (s1 - src0) / p["rate"]
        segs.append({"e0": _r(e0), "e1": _r(e1), "p0": _r(s0 + bs), "p1": _r(s1 + bs)})
    segs.sort(key=lambda s: (s["e0"], s["p0"]))
    return segs


def resolve_edit(cues, pictures, blocks):
    """Where each cue lands on the cut. Returns new cue dicts.

    A cue whose scene is split or re-ordered on the cut is NOT given one
    window stretched across the gap — it is flagged, because a music cue laid
    across somebody else's scene is worse than a cue left for a person to
    place.
    """
    out = []
    for cue in cues:
        c = dict(cue)
        a, b = _int(c.get("start_ms")), _int(c.get("end_ms"))
        segs = map_range(a, b, pictures, blocks) if b > a else []
        if not segs:
            c["edit_start_ms"] = None
            c["edit_end_ms"] = None
            c["edit_note"] = "not on this cut"
        else:
            covered = sum(s["p1"] - s["p0"] for s in segs)
            contiguous = True
            for i in range(1, len(segs)):
                if segs[i]["e0"] - segs[i - 1]["e1"] > ADJACENT_MS \
                        or segs[i]["p0"] < segs[i - 1]["p0"]:
                    contiguous = False
            c["edit_start_ms"] = segs[0]["e0"]
            c["edit_end_ms"] = max(s["e1"] for s in segs)
            if not contiguous:
                c["edit_note"] = "split or re-ordered on this cut"
            elif covered * 2 < (b - a):
                c["edit_note"] = "mostly trimmed out of this cut"
            else:
                c["edit_note"] = None
        out.append(c)
    return out


def edit_sig(pictures):
    return fnv1a("|".join("%s@%d+%d/%d" % (str(p["block_id"])[:8], p["t_start_ms"],
                                            p["duration_ms"], p["in_ms"])
                          for p in pictures))


# ------------------------------------------------------------- speech -----

def block_speech(blocks, spine_lines, transcripts, clock):
    """Speech inside each block, in TAKE time (ms from the take's start).

    Best evidence first: what the reviewer's ASR measured on the take itself
    (`take_reviews.transcript.matches`, seconds), then the spine's recording
    (ground truth for the audiolock, very close for the reference path), then
    the recordings the render staged (`generation_blocks.audio_refs` — measured
    clip lengths at the offsets the prompt placed them), then an estimate from
    the words — each block uses the best one it has.
    """
    beats = {}
    for sc in clock:
        for b in sc["beats"]:
            beats[b["id"]] = b
    out = {}
    for bl in blocks or []:
        bid = bl.get("id")
        bs, be = _int(bl.get("t_start_ms")), _int(bl.get("t_end_ms"))
        spans = []
        tr = (transcripts or {}).get(bid)
        if tr:
            for m in tr:
                if m.get("t0") is None or m.get("t1") is None:
                    continue
                t0, t1 = _r(_num(m["t0"]) * 1000), _r(_num(m["t1"]) * 1000)
                if t1 > t0:
                    spans.append({"t0_ms": t0, "t1_ms": t1,
                                  "speaker": _str(m.get("speaker"), 60) or None,
                                  "source": "transcript"})
        if not spans and spine_lines:
            for ln in spine_lines:
                t0, t1 = _int(ln.get("t0_ms")), _int(ln.get("t1_ms"))
                if t1 <= bs or t0 >= be:
                    continue
                spans.append({"t0_ms": max(t0, bs) - bs, "t1_ms": min(t1, be) - bs,
                              "speaker": _str(ln.get("speaker"), 60) or None,
                              "source": "spine"})
        if not spans:
            spans = refs_speech(bl, [beats[b] for b in bl.get("beat_ids") or []
                                     if b in beats])
        if not spans:
            for beat_id in bl.get("beat_ids") or []:
                b = beats.get(beat_id)
                est = estimate_speech(b) if b else None
                if not est:
                    continue
                t0, t1, spk = est
                if t1 > bs and t0 < be:
                    spans.append({"t0_ms": max(t0, bs) - bs, "t1_ms": min(t1, be) - bs,
                                  "speaker": spk, "source": "estimate"})
        spans.sort(key=lambda s: (s["t0_ms"], s["t1_ms"]))
        out[bid] = spans
    return out


def refs_speech(block, beats):
    """Speech in TAKE time from the dialogue a master pass staged — the
    block's `audio_refs` slots (handlers/blocks.py writes them beside the
    compiled prompt).

    beats: the block's beats on the plan clock. Shot N of the compile is the
    Nth of them in plan order — the compiler numbers shots by (scene idx, beat
    idx), not by `beat_ids` array order — and a slot's `at_ms` is relative to
    its shot's start. Two clock rules, both the render's own:
    - a `line` slot in SHOT 1 carries the warmup (shot 1 opens at render t=0
      and the trim removes the warmup — `dialogue_spine.ref_slot_offsets`), so
      it comes off here; an `exchange` slot's per-line offsets never did;
    - `dur_ms` is the recording's measured length. An exchange line has none on
      the slot, so its length is estimated from the words.
    Every span takes the estimate's tail margin: the offset is an instruction
    H3 is measured treating as advisory (it starts lines late), not a
    measurement of the take.
    """
    slots = block.get("audio_refs") or []
    if not isinstance(slots, list) or not slots:
        return []
    bs = _int(block.get("t_start_ms"))
    content = max(0, _int(block.get("t_end_ms")) - bs)
    order = sorted(beats or [], key=lambda b: (_int(b.get("start_ms")), str(b.get("id"))))
    starts = {i + 1: _int(b.get("start_ms")) - bs for i, b in enumerate(order)}
    warmup = _r(_int((block.get("trim") or {}).get("warmup_f")) * 1000 / RENDER_FPS)
    out = []

    def add(shot, at, dur, speaker):
        if shot not in starts or at is None:
            return
        t0 = starts[shot] + at
        t1 = min(content, t0 + max(0, dur) + SPEECH_TAIL_MS)
        t0 = max(0, t0)
        if t1 > t0:
            out.append({"t0_ms": t0, "t1_ms": t1, "speaker": speaker,
                        "source": "audio_refs"})

    for sl in slots:
        if not isinstance(sl, dict):
            continue
        if sl.get("kind") == "line":
            shot = _int(sl.get("shot_idx"))
            at = sl.get("at_ms")
            at = None if at is None else _int(at) - (warmup if shot == 1 else 0)
            dur = _int(sl.get("dur_ms")) or spoken_ms([{"line": sl.get("text")}])
            add(shot, at, dur, _str(sl.get("name"), 60) or None)
        elif sl.get("kind") == "exchange":
            for ln in sl.get("lines") or []:
                if not isinstance(ln, dict):
                    continue
                at = ln.get("at_ms")
                add(_int(ln.get("shot_idx")), None if at is None else _int(at),
                    spoken_ms([ln]), _str(ln.get("speaker"), 60) or None)
    out.sort(key=lambda s_: (s_["t0_ms"], s_["t1_ms"]))
    return out


def dialogue_windows(pictures, blocks, clock, *, transcripts=None, spine_lines=None,
                     extra=()):
    """Where dialogue sits on the CUT's clock: [{t0_ms, t1_ms, speaker, source}].

    Each block's speech in take time (`block_speech`, best evidence first),
    carried through its picture clip(s) on the base lane (`speech_spans` —
    clip.t_start_ms + (take_t - clip.in_ms) / rate, clipped to the clip), plus
    whole clips from a dialogue lane that are not a picture's own detached
    sound (`extra`). This is what `duck_automation` ducks under.
    """
    per_block = block_speech(blocks, spine_lines, transcripts, clock)
    return speech_spans(pictures, per_block, extra)


def speech_spans(pictures, spans_by_block, extra=()):
    """Take-time speech -> the cut's clock, through each picture clip's trim,
    plus whole clips on a dialogue lane that are not a picture's detached
    audio (a VO line somebody dropped in)."""
    out = []
    for p in pictures:
        if p["reversed"]:
            continue
        src0 = p["in_ms"]
        src1 = p["in_ms"] + p["duration_ms"] * p["rate"]
        for sp in spans_by_block.get(p["block_id"]) or []:
            s0, s1 = max(sp["t0_ms"], src0), min(sp["t1_ms"], src1)
            if s1 <= s0:
                continue
            out.append({"t0_ms": _r(p["t_start_ms"] + (s0 - src0) / p["rate"]),
                        "t1_ms": _r(p["t_start_ms"] + (s1 - src0) / p["rate"]),
                        "speaker": sp.get("speaker"), "source": sp.get("source")})
    for c in extra or ():
        t0 = _int(c.get("t_start_ms"))
        out.append({"t0_ms": t0, "t1_ms": t0 + max(0, _int(c.get("duration_ms"))),
                    "speaker": None, "source": "lane"})
    out.sort(key=lambda s: (s["t0_ms"], s["t1_ms"]))
    return out


# ---------------------------------------------------------------- ducking ---

def _merge_regions(spans, gap):
    """[[t0, t1, depth|None]]: a merged region ducks as deep as its deepest
    window (None = the caller's default depth)."""
    regions = []
    for s in spans:
        t0, t1 = _int(s["t0_ms"]), _int(s["t1_ms"])
        d = s.get("depth")
        if t1 <= t0:
            continue
        if regions and t0 - regions[-1][1] <= gap:
            if t1 > regions[-1][1]:
                regions[-1][1] = t1
            if d is not None:
                regions[-1][2] = d if regions[-1][2] is None else max(regions[-1][2], d)
        else:
            regions.append([t0, t1, d])
    return regions


def automation_at(points, t_ms):
    """A curve's gain at `t_ms`, the way both engines read it (worker/mix.py
    `gain_at_ms`, src/lib/mix.ts): linear IN dB between points, flat outside
    the ends. An empty curve is 0 dB here — the fader is the caller's to add,
    since a curve with points REPLACES the lane fader in both engines."""
    pts = sorted(((_num(p.get("t_ms")), _num(p.get("gain_db"))) for p in points or []
                  if isinstance(p, dict) and "t_ms" in p and "gain_db" in p),
                 key=lambda q: q[0])
    if not pts:
        return 0.0
    if t_ms <= pts[0][0]:
        return pts[0][1]
    if t_ms >= pts[-1][0]:
        return pts[-1][1]
    for i in range(1, len(pts)):
        (a_t, a_g), (b_t, b_g) = pts[i - 1], pts[i]
        if t_ms <= b_t:
            span = b_t - a_t
            if span <= 0:
                return b_g
            return a_g + (b_g - a_g) * (t_ms - a_t) / span
    return pts[-1][1]


def _curve(base):
    """`base` as a point list: None -> [], a number -> a flat fader, a list ->
    itself."""
    if base is None:
        return []
    if isinstance(base, (int, float)):
        return [{"t_ms": 0, "gain_db": _db1(base)}]
    return [p for p in base if isinstance(p, dict)]


def simplify_automation(points):
    """Drop points the curve does not need: a repeat of the same instant (the
    last one given is kept) and a middle point that lies on the line between
    its neighbours. Strictly increasing t_ms out, which is what makes a curve
    editable point by point."""
    by_t = {}
    for p in points or []:
        by_t[_int(p.get("t_ms"))] = _db1(_num(p.get("gain_db")))
    pts = [{"t_ms": t, "gain_db": by_t[t]} for t in sorted(by_t)]
    out = []
    for p in pts:
        while len(out) >= 2:
            a, b = out[-2], out[-1]
            span = p["t_ms"] - a["t_ms"]
            mid = a["gain_db"] + (p["gain_db"] - a["gain_db"]) * \
                (b["t_ms"] - a["t_ms"]) / span
            if abs(mid - b["gain_db"]) < 0.05:
                out.pop()
            else:
                break
        out.append(p)
    # A flat run at the head or tail says nothing a flat end does not.
    while len(out) >= 2 and out[0]["gain_db"] == out[1]["gain_db"]:
        out.pop(0)
    while len(out) >= 2 and out[-1]["gain_db"] == out[-2]["gain_db"]:
        out.pop()
    return out


def compose_automation(*curves):
    """The SUM in dB of several automation curves, as one curve.

    Both engines interpolate linearly in dB between points and hold flat past
    the ends, so a sum sampled at the union of every curve's points is exact —
    not an approximation — everywhere. Clamped to the automation range
    ([-30, +6] dB; -30 is silence)."""
    lists = [_curve(c) for c in curves]
    ts = sorted({_int(p.get("t_ms")) for pts in lists for p in pts})
    out = [{"t_ms": t, "gain_db": _db1(_clamp(sum(automation_at(pts, t) for pts in lists),
                                            AUTO_MIN_DB, AUTO_MAX_DB))}
           for t in ts]
    return simplify_automation(out)


def _duck_regions_points(regions, low, attack, release, hold, end_ms):
    pts = []
    for t0, t1, d in regions:
        # a region's own depth (a window that carried one), else the default
        lo = low if d is None else _clamp(-abs(_num(d)), AUTO_MIN_DB, 0.0)
        down = t0 - attack
        up = t1 + hold
        rest = up + release
        if end_ms is not None:
            up = min(up, _int(end_ms))
            rest = min(rest, _int(end_ms))
        if down <= 0:
            if not pts:
                # the ramp is cut by the head of the lane: start part-way down
                at0 = lo if t0 <= 0 or attack <= 0 else lo * (0 - down) / attack
                pts.append({"t_ms": 0, "gain_db": _db1(at0)})
                if t0 > 0:
                    pts.append({"t_ms": t0, "gain_db": _db1(lo)})
        else:
            if not pts or down > pts[-1]["t_ms"]:
                pts.append({"t_ms": down, "gain_db": 0.0})
            pts.append({"t_ms": max(down + 1, t0, pts[-1]["t_ms"] + 1),
                        "gain_db": _db1(lo)})
        if up > pts[-1]["t_ms"]:
            pts.append({"t_ms": up, "gain_db": _db1(lo)})
        if rest > pts[-1]["t_ms"]:
            pts.append({"t_ms": rest, "gain_db": 0.0})
    return pts


def duck_automation(windows, *, depth_db=None, attack_ms=None, release_ms=None,
                    merge_gap_ms=None, hold_ms=None, base=None, end_ms=None,
                    max_points=None):
    """`tracks.automation` that dips a lane under dialogue — pure.

    windows: [{t0_ms, t1_ms, depth_db?}] on the CUT's clock (`dialogue_windows`).
    A window's own `depth_db` wins over the call's (duck to a target: each cue
    under a line dips by its own margin, `duck_depth_db`); merged windows duck
    as deep as the deepest of them.
    Returns [{t_ms, gain_db}], strictly increasing in t_ms: `depth_db` down
    across each window (reached `attack_ms` early, released over `release_ms`
    after), 0 dB everywhere else — or, with `base` (a number: the lane fader;
    a list: the lane's existing curve), that base plus the duck, summed in dB.

    It is AUTOMATION, not a sidechain, on purpose: both engines already render
    a lane's curve identically (worker/mix.py `volume_filter`, src/lib/mix.ts
    `trackGainDbAt`), a person can SEE it and drag a point, and a curve with
    points REPLACES the lane fader — which is why a lane with a fader wants
    `base=<gain_db>` and not a bare duck.

    Merging: windows that overlap, touch, or sit closer than `merge_gap_ms`
    are held down together — a duck that pumps back up between two lines of
    one conversation is the classic bad duck. The gap is never less than one
    attack + release, so neighbouring ramps can never cross (a crossed ramp is
    a curve that goes up while it should be going down). It widens further
    until the curve fits `max_points` (the UI's 64: past that it is a drawing
    nobody can edit point by point, and the renderer compiles every point into
    one nested ffmpeg expression).
    """
    depth = -abs(_num(DUCK["depth_db"] if depth_db is None else depth_db))
    attack = max(0, DUCK["attack_ms"] if attack_ms is None else _int(attack_ms))
    release = max(0, DUCK["release_ms"] if release_ms is None else _int(release_ms))
    hold = max(0, DUCK["hold_ms"] if hold_ms is None else _int(hold_ms))
    gap = max(0, DUCK["merge_gap_ms"] if merge_gap_ms is None else _int(merge_gap_ms))
    cap = max(4, DUCK["max_points"] if max_points is None else _int(max_points))
    low = _clamp(depth, AUTO_MIN_DB, 0.0)
    spans = sorted(({"t0_ms": max(0, _int(w.get("t0_ms"))), "t1_ms": _int(w.get("t1_ms")),
                     "depth": (abs(_num(w["depth_db"])) if w.get("depth_db") is not None
                               else None)}
                    for w in windows or [] if isinstance(w, dict)),
                   key=lambda w: (w["t0_ms"], w["t1_ms"]))
    gap = max(gap, attack + release + hold)
    base_pts = _curve(base)
    while True:
        regions = _merge_regions(spans, gap)
        duck = _duck_regions_points(regions, low, attack, release, hold, end_ms)
        out = compose_automation(base_pts, duck) if base_pts else simplify_automation(duck)
        if len(out) <= cap or len(regions) <= 1:
            return out
        gap = _int(gap * 1.5) + 1


def duck_points(spans, *, base_db=0.0, depth_db=None, **kw):
    """`duck_automation` resting on a flat fader — the placement's call."""
    return duck_automation(spans, depth_db=depth_db, base=_num(base_db), **kw)


def regions_to_spans(regions):
    return [{"t0_ms": r[0], "t1_ms": r[1]} for r in regions]


def points_sig(points):
    return fnv1a("|".join("%d:%s" % (_int(p.get("t_ms")), _db1(_num(p.get("gain_db"))))
                          for p in sorted(points or [], key=lambda p: _int(p.get("t_ms")))))


# --------------------------------------------------------- lanes / roles ---

def _tokens(name):
    out = []
    for t in _TOKEN.findall(str(name or "").lower()):
        t = t.rstrip("0123456789")
        if t:
            out.append(t)
    return out


def lane_role(track, clips=(), assets=None):
    """What a lane is FOR: dialogue, music, ambience, sfx, picture, or None.

    `tracks.role` when the column exists and says so; otherwise the lane's
    name; otherwise what is on it. The column is optional on purpose — a
    database without it still gets stems and ducking, read off names the
    placement writes itself.
    """
    r = str((track or {}).get("role") or "").lower()
    if r in ROLES:
        return r
    if (track or {}).get("kind") == "video":
        return "picture"
    toks = _tokens((track or {}).get("name"))
    for role in ROLES:
        for w in ROLE_WORDS[role]:
            if w in toks:
                return role
    votes = {}
    for c in clips or ():
        if c.get("track_id") != (track or {}).get("id"):
            continue
        if c.get("linked_clip_id"):
            votes["dialogue"] = votes.get("dialogue", 0) + 1
            continue
        meta = ((assets or {}).get(c.get("asset_id")) or {}).get("meta") or {}
        role = HINT_ROLE.get(meta.get("kind_hint") or meta.get("kind"))
        if role:
            votes[role] = votes.get(role, 0) + 1
    if votes:
        best = sorted(votes.items(), key=lambda kv: (-kv[1], ROLES.index(kv[0])))
        return best[0][0]
    return None


def stem_of(role):
    return STEM_OF_ROLE.get(role or "", "effects")


# ------------------------------------------------------------- levels -----

def cue_gain_db(cue, asset_lufs=None):
    """The clip gain that seats a cue at its kind's level under the dialogue,
    moved by its intensity."""
    kind = cue.get("kind")
    if kind not in BELOW_DIALOGUE_LU:
        return 0.0
    target = DIALOGUE_REF_LUFS - BELOW_DIALOGUE_LU[kind] + \
        INTENSITY_DB.get(_clamp(_int(cue.get("intensity"), 3), 0, MAX_INTENSITY), 0.0)
    lufs = _num(asset_lufs, ASSUMED_LUFS[kind]) if asset_lufs is not None \
        else ASSUMED_LUFS[kind]
    g = _clamp(target - lufs, CLIP_GAIN_MIN, CLIP_GAIN_MAX)
    return _r(g * 2) / 2.0


def cue_clear_lufs(cue, asset_lufs=None):
    """Where a placed cue plays when nobody speaks: its render's loudness (the
    family's assumed level when it was never measured) plus the clip gain
    placement gives it — i.e. its target, unless the gain hit its bounds."""
    kind = cue.get("kind")
    assumed = ASSUMED_LUFS.get(kind, ASSUMED_LUFS["music"])
    base = _num(asset_lufs, assumed) if asset_lufs is not None else assumed
    return base + cue_gain_db(cue, asset_lufs)


def duck_depth_db(cue, asset_lufs=None):
    """How far one music cue dips under a line: from its own clear level down
    to DIALOGUE_REF_LUFS - UNDER_SPEECH_LU, never below 0 or past
    DUCK_DEPTH_MAX. A quiet intensity-1 bed barely moves; a full cue ducks
    hard."""
    d = cue_clear_lufs(cue, asset_lufs) - (DIALOGUE_REF_LUFS - UNDER_SPEECH_LU)
    return _r(_clamp(d, 0.0, DUCK_DEPTH_MAX) * 2) / 2.0


def cue_lufs(cue):
    """The cue render's measured loudness — only when it was measured on the
    render the cue plays now. A re-render changes the asset and leaves the
    old reading behind in `provenance`; trusting it would level the new render
    by the old one's loudness."""
    prov = cue.get("provenance") or {}
    if prov.get("lufs") is None:
        return None
    if prov.get("asset_id") and prov.get("asset_id") != cue.get("asset_id"):
        return None
    return prov.get("lufs")


# SPEECH SITS ABOUT 1 LU OVER A DIALOGUE TAKE'S WHOLE-TAKE READING: the median
# of speech_lufs - integrated_lufs over 117 reviewed takes (2026-09-25; mean
# 1.8, SD 2.1). It is the fallback for a take whose speech was never metered —
# lines too short for the meter ("Huh." / "That's new.") left Undertow EP01 v2's
# b21 unlevelled, ~2.7 LU over every other block (OWNER_DECISIONS_v2 item 12).
# An estimate within ~2 LU beats keeping 0 dB, which is what it did before.
SPEECH_OVER_INTEGRATED_LU = 1.1


def dialogue_gain_db(level, offset=0.0, estimate=False):
    """The clip gain that seats one dialogue clip's SPEECH at the dialogue
    reference (moved by the delivery's `offset`, see `delivery_offset`), or
    None when its take's speech was never measured (it keeps its level).
    `level` is {speech_lufs, integrated_lufs} for the take on the clip.
    Deliberately NOT the whole-take reading when the speech was metered: a
    fight's impacts or a storm bed would drag a line down with them.

    `estimate` lets the whole-take reading stand in, moved by
    `SPEECH_OVER_INTEGRATED_LU`, when the speech itself is missing. Only for a
    block KNOWN to speak: a block nobody knows about may be a bed, and
    levelling a bed as speech is a worse error than leaving it alone."""
    sl = (level or {}).get("speech_lufs")
    if sl is None or isinstance(sl, bool):
        il = (level or {}).get("integrated_lufs")
        if not estimate or il is None or isinstance(il, bool):
            return None
        sl = _num(il) + SPEECH_OVER_INTEGRATED_LU
    g = _clamp(DIALOGUE_REF_LUFS + _num(offset) - _num(sl),
               DIALOGUE_GAIN_MIN, DIALOGUE_GAIN_MAX)
    return _r(g * 2) / 2.0


# DELIVERY SURVIVES THE LEVELLING (audio-voice.md §5.9). Every recorded line is
# levelled flat to -20 LUFS before H3 hears it (a strong reference is what H3
# copies — media.LINE_TARGET_LUFS), so a whisper would otherwise play exactly
# as loud as a shout; the intent is restored here, at the final mix, from the
# writer's own delivery note. The LONGEST line in the block decides, since the
# level is one gain for the whole clip.
DELIVERY_OFFSET_LU = (
    (re.compile(r"(?i)\b(barely a whisper|whisper(?:s|ed|ing)?)\b"), -4.0),
    (re.compile(r"(?i)\b(quiet(?:ly)?|soft(?:ly)?|gentl[ey]|hushed|murmur(?:s|ed|ing)?|"
                r"under (?:his|her|their) breath)\b"), -2.0),
    (re.compile(r"(?i)\b(shout(?:s|ed|ing)?|yell(?:s|ed|ing)?|scream(?:s|ed|ing)?|"
                r"bellow(?:s|ed|ing)?)\b"), 2.0),
)


def delivery_offset(lines):
    """LU to move a block's dialogue target by, from the delivery note of its
    longest line (by words); 0 when it has none or names no register. Pure."""
    best = None
    for d in lines or ():
        if not isinstance(d, dict) or not (d.get("line") or "").strip():
            continue
        if best is None or len(d["line"].split()) > len(best["line"].split()):
            best = d
    if best is None:
        return 0.0
    note = str(best.get("delivery") or "")
    for rx, off in DELIVERY_OFFSET_LU:
        if rx.search(note):
            return off
    return 0.0


# A BLOCK WITH NO DIALOGUE IS LEVELLED AS A BED (audio-voice.md §5.7): never
# louder than the dialogue reference — Undertow's hottest ambience blocks sat at
# -13.9..-16.4 LUFS, 7-9 LU OVER its levelled speech — and a near-silent one
# lifted a little so the room does not drop out between scenes.
AMBIENCE_MAX_LUFS = DIALOGUE_REF_LUFS
AMBIENCE_QUIET_LUFS, AMBIENCE_LIFT_TO, AMBIENCE_LIFT_MAX = -38.0, -32.0, 6.0


def bed_gain_db(level):
    """The clip gain for a dialogue-FREE block's own sound, from its take's
    integrated loudness, or None when it was never measured. Pure."""
    lv = level or {}
    i = lv.get("integrated_lufs")
    if i is None or isinstance(i, bool):
        return None
    i = _num(i)
    if i > AMBIENCE_MAX_LUFS:
        g = AMBIENCE_MAX_LUFS - i
    elif i < AMBIENCE_QUIET_LUFS:
        g = min(AMBIENCE_LIFT_MAX, AMBIENCE_LIFT_TO - i)
    else:
        g = 0.0
    return _r(_clamp(g, -18.0, AMBIENCE_LIFT_MAX) * 2) / 2.0


# ------------------------------------------------------------ generation ---

def _theme(sheet, cue):
    tid = cue.get("theme_id") or "main"
    for t in (sheet or {}).get("themes") or []:
        if t.get("id") == tid:
            return t
    for t in (sheet or {}).get("themes") or []:
        if t.get("id") == "main":
            return t
    return {}


INTENSITY_WORDS = {1: "sparse, minimal", 2: "restrained", 3: "steady underscore",
                   4: "building, fuller", 5: "full, driving"}

# A cue's PURPOSE is the composer's prose ("a low, slowly pulsing warning grows
# into dread, without resolving") and ACE-Step reads tags, so for its whole
# life the purpose reached Music 3 and never ACE-Step — every ACE cue of an
# episode rendered from the same caption and an intensity word. The vendor's
# order is genre, instruments, vocal, MOOD, production; this is the mood slot,
# compiled deterministically from the words the composer used (invariant #6:
# the model writes structure, code writes the vendor format). First match per
# row, in table order, at most MOOD_TAGS_MAX.
MOOD_LEXICON = (
    (("dread",), "dread"),
    (("warning", "ominous", "foreboding"), "ominous"),
    (("menace", "menacing", "threat"), "menacing"),
    (("tension", "tense", "tighten"), "tension"),
    (("pulse", "pulsing"), "slow pulse"),
    (("urgent", "urgency"), "urgent"),
    (("panic", "terror", "fear"), "fearful"),
    (("drive", "driving", "ostinato", "chase"), "driving"),
    (("sacrifice", "elegy", "elegiac"), "elegiac"),
    (("grief", "loss", "mourn"), "mournful"),
    (("relief", "drain"), "relief"),
    (("peace", "calm", "settle", "breathe"), "peaceful"),
    (("joy", "tender", "warmth", "intimate"), "tender"),
    (("hope", "resolve", "truce"), "hopeful"),
    (("unresolv", "without resolving", "unanswered"), "unresolved"),
    (("cold", "motionless"), "cold"),
    (("friction",), "friction"),
    (("climax", "greatest", "full ensemble"), "climactic"),
    (("sparse", "silence", "isolated", "bare"), "sparse"),
)
MOOD_TAGS_MAX = 4
PRODUCTION_TAGS_MAX = 3
_TAG_DROP = {"a", "an", "the", "character", "feel", "sound"}


def mood_tags(purpose):
    text = (purpose or "").lower()
    out = []
    for stems, tag in MOOD_LEXICON:
        if tag not in out and any(s in text for s in stems):
            out.append(tag)
        if len(out) >= MOOD_TAGS_MAX:
            break
    return out


def production_tags(text):
    """The score's production note as short tags. It is written as a sentence
    ("a 1970s acoustic chamber recording character with close, dry microphones,
    gentle tape saturation … and no glossy modern mastering"), which a tag
    encoder reads badly. Split on commas and joining words, keep fragments of
    two to four words, and DROP a negation — these models cannot subtract, so
    "no glossy mastering" is two tags asking for glossy mastering."""
    out = []
    for part in re.split(r",|;|\bwith\b|\band\b", text or ""):
        words = [w for w in re.findall(r"[A-Za-z0-9][A-Za-z0-9'-]*", part)
                 if w.lower() not in _TAG_DROP]
        if len(words) < 2 or words[0].lower() in ("no", "not", "never", "without"):
            continue
        tag = " ".join(words[-4:]).lower()
        if tag not in out:
            out.append(tag)
        if len(out) >= PRODUCTION_TAGS_MAX:
            break
    return out


def neighbours(sheet, cue):
    """The music cues either side of this one on the plan clock."""
    music = [c for c in (sheet or {}).get("cues") or []
             if c.get("kind") in ("music", "silence") and c.get("backend") != "import"]
    music.sort(key=lambda c: (_int(c.get("start_ms")), str(c.get("id"))))
    prev = nxt = None
    for i, c in enumerate(music):
        if c.get("id") == cue.get("id"):
            prev = music[i - 1] if i > 0 else None
            nxt = music[i + 1] if i + 1 < len(music) else None
    return prev, nxt


def pads(cue, prev, nxt, *, edit=False):
    """(head, tail) ms a music cue's render and clip reach past its window:
    half a crossfade either side of a shared boundary, a ring-out tail."""
    if cue.get("kind") != "music":
        return 0, 0
    s = "edit_start_ms" if edit else "start_ms"
    e = "edit_end_ms" if edit else "end_ms"
    head = tail = 0
    if prev and prev.get("kind") == "music" and prev.get("transition") == "crossfade" \
            and prev.get(e) is not None and cue.get(s) is not None \
            and abs(_int(cue.get(s)) - _int(prev.get(e))) <= ADJACENT_MS:
        head = CROSSFADE_MS // 2
    if cue.get("transition") == "crossfade" and nxt and nxt.get("kind") == "music" \
            and nxt.get(s) is not None and cue.get(e) is not None \
            and abs(_int(nxt.get(s)) - _int(cue.get(e))) <= ADJACENT_MS:
        tail = CROSSFADE_MS // 2
    elif cue.get("transition") == "ring_out":
        tail = RING_OUT_MS
    return head, tail


def cue_prompt(sheet, cue, *, family=None):
    """The generation prompt, compiled deterministically — invariant #6 one
    media kind over: the sheet holds structure, this writes the vendor format.
    A cue's own `prompt` (a person's words) always wins."""
    if cue.get("prompt"):
        return cue["prompt"]
    kind = cue.get("kind")
    backend = family or cue.get("backend")
    purpose = _str(cue.get("purpose"), 160)
    if kind == "music":
        t = _theme(sheet, cue)
        inten = _clamp(_int(cue.get("intensity"), 3), 1, MAX_INTENSITY)
        if backend == "music3":
            head = t.get("idiom") or "cinematic score"
            bits = [head]
            if t.get("bpm"):
                bits.append("around %d BPM" % t["bpm"])
            if t.get("key"):
                bits.append("in %s" % t["key"])
            s = ", ".join(bits) + ". Film underscore: it plays beneath dialogue " \
                "and never competes with a voice, leaving the midrange open."
            if t.get("instrumentation"):
                s += " Arrangement: " + ", ".join(t["instrumentation"]) + "."
            s += " %s." % INTENSITY_WORDS[inten].capitalize()
            if purpose:
                s += " This cue: %s." % purpose.rstrip(".")
            return s
        if backend == "yue2":
            # YuE2's [Tags] field reads genre, instruments, mood and tempo; the
            # community's rule for keeping vocals out is to name NO singer and
            # no language at all — so "instrumental" leads and nothing sung is
            # described. Tempo and key are also in the score (Q:, K:).
            ytags = []
            for x in ["instrumental film underscore", t.get("idiom")] + \
                    list(t.get("instrumentation") or []) + [INTENSITY_WORDS[inten]] + \
                    mood_tags(purpose) + production_tags(t.get("production")) + \
                    (["%d BPM" % t["bpm"]] if t.get("bpm") else []) + \
                    ([t["key"]] if t.get("key") else []):
                x = _str(x, 60)
                if x and x.lower() not in [y.lower() for y in ytags]:
                    ytags.append(x)
            return ", ".join(ytags[:20])
        # The vendor's order: genre, instruments, vocal (none), mood, production.
        tags = []
        for x in [t.get("idiom")] + ["film score", "underscore"] + \
                list(t.get("instrumentation") or []) + ["instrumental"] + \
                [INTENSITY_WORDS[inten]] + mood_tags(purpose) + \
                production_tags(t.get("production")):
            x = _str(x, 60)
            if x and x.lower() not in [y.lower() for y in tags]:
                tags.append(x)
        return ", ".join(tags[:20])
    secs = max(1, _r((_int(cue.get("end_ms")) - _int(cue.get("start_ms"))) / 1000.0))
    if kind == "ambience":
        return "%s, continuous ambience bed, no music, no voices. Length: %d seconds." % (
            purpose.rstrip(".") or "quiet room tone", secs)
    if kind == "sfx":
        return "%s. Length: %d seconds." % (purpose.rstrip(".") or "a single sound", secs)
    return ""


def cue_score(sheet, cue, window_ms):
    """The score a YuE2 cue plays -> (score dict, None) or (None, reason).

    A cue's own `abc` (a person's or the Director's revision) is used as
    written once it parses; otherwise one is COMPOSED from the cue's theme —
    its key, tempo and motif — at the window's length, with the vocal line
    silent (yue2_score). The theme is written once and restated per cue, which
    is what lets a revision be checked as "same theme, new harmony" rather
    than listened for."""
    import yue2_score as Y
    try:
        if cue.get("abc"):
            rep = Y.check(cue["abc"])
            tags = [l[2:].split()[0] for l in cue["abc"].splitlines()
                    if l.startswith("% ") and l[2:].split()]
            lyrics = "\n".join("[%s]" % t for i, t in enumerate(tags)
                               if i == 0 or tags[i - 1] != t) or "[instrumental]"
            return {"abc": cue["abc"], "lyrics": lyrics, "source": "cue",
                    "nominal_ms": rep["nominal_ms"],
                    "max_duration_s": Y.max_duration_s(rep["nominal_ms"])}, None
        t = _theme(sheet, cue)
        inten = _clamp(_int(cue.get("intensity"), 3), 1, MAX_INTENSITY)
        sc = Y.compose_cue(key=t.get("key") or "D minor", bpm=t.get("bpm") or 72,
                           window_ms=window_ms, intensity=inten,
                           purpose=cue.get("purpose") or "",
                           motif_abc=t.get("motif_abc"),
                           motif_chords=t.get("motif_chords") or None,
                           ending=cue.get("transition") or "crossfade",
                           motif_shift=-1 if inten <= 2 else 0)
        sc["source"] = "composed"
        return sc, None
    except Y.ScoreError as e:
        return None, "the YuE2 score does not parse: %s" % e


def cue_job(sheet, cue, *, storyboard_id, project_id=None, episode_id=None,
            source_asset_id=None, block_id=None, priority=5, local_ok=False,
            override=None):
    """-> (job_row, None) or (None, reason). The job a cue renders through,
    shaped exactly as the existing kinds read their payloads — with a
    late-bound `target: {storyboard_id, cue_id}` so the finished asset lands
    on the cue it was made for rather than on the storyboard's master track.
    """
    kind = cue.get("kind")
    if kind == "silence":
        return None, "silence is not rendered"
    be_id = cue.get("backend") or DEFAULT_BACKEND.get(kind)
    be = BACKENDS.get(be_id)
    if not be:
        return None, "unknown backend %r" % be_id
    if not be["production"]:
        return None, UNAVAILABLE.get(be_id, "%s is not available in production" % be_id)
    if be.get("local_only") and not (local_ok or override):
        return None, UNAVAILABLE.get(be_id, "%s runs only on your own machine" % be_id)
    if kind not in be["kinds"]:
        return None, "%s cannot render a %s cue" % (be_id, kind)
    if not be["job"]:
        return None, "an %s cue is attached, not rendered — set its asset" % be_id
    if kind in ("ambience", "sfx") and cue.get("native_audio_policy") == "keep":
        return None, "the take's own sound carries it (policy keep) — switch to " \
                     "sweeten to layer a generated one"
    if _int(cue.get("attempts")) >= MAX_ATTEMPTS:
        return None, "%d attempts already — change something before trying again" \
               % MAX_ATTEMPTS
    prev, nxt = neighbours(sheet, cue)
    head, tail = pads(cue, prev, nxt)
    want = _int(cue.get("end_ms")) - _int(cue.get("start_ms")) + head + tail
    note = None
    if want > be["max_ms"]:
        note = "%s renders at most %ds; the cue wants %.1fs — the rest of the " \
               "window is left unscored" % (be_id, be["max_ms"] // 1000, want / 1000.0)
    want = render_ms(be_id, want)
    target = {"storyboard_id": storyboard_id, "cue_id": cue.get("id")}
    t = _theme(sheet, cue)
    label = "cue %s · %s" % (cue.get("id"), _str(cue.get("purpose"), 40) or kind)
    payload = {"prompt": cue_prompt(sheet, cue), "duration_ms": want,
               "model_key": be["model_key"], "target": target,
               "project_id": project_id, "label": label}
    if be["job"] == "music_gen":
        payload["instrumental"] = True
        payload["seed"] = int(fnv1a("%s|%s" % (storyboard_id, t.get("id") or "main")), 16) \
            % 2147483647
        if be_id == "ace-step":
            if t.get("bpm"):
                payload["bpm"] = t["bpm"]
            if t.get("key"):
                payload["key_scale"] = t["key"]
            payload["time_signature"] = "4"
        elif be_id == "yue2":
            score, why = cue_score(sheet, cue, want)
            if score is None:
                return None, why
            payload.update({"abc": score["abc"], "lyrics": score["lyrics"],
                            "abc_source": score["source"],
                            "max_duration_s": score["max_duration_s"],
                            "prompt": cue_prompt(sheet, cue, family="yue2")})
            if score["source"] == "cue" and cue.get("asset_id"):
                # A cue re-rendered from a score of its OWN is a revision of the
                # render it replaces: the asset then records what it revised and
                # whether the theme survived (music.py's theme_check), so the
                # original and the revised score and audio stay comparable.
                edit = next((h for h in reversed(cue.get("history") or [])
                             if "abc" in (h.get("changed") or [])), None)
                payload["revision_of"] = cue["asset_id"]
                payload["revision_note"] = "cue %s: its own score%s" % (
                    cue.get("id"), " (edited by %s)" % edit["by"] if edit and edit.get("by") else "")
            if override:
                payload["local_only_override"] = override
    elif be["job"] == "sfx_gen":
        payload["category"] = "sfx"
        payload["seed"] = int(fnv1a("%s|%s" % (storyboard_id, cue.get("id"))), 16) \
            % 2147483647
    elif be["job"] == "v2a_gen":
        if not source_asset_id:
            return None, "mmaudio scores a picture — this cue's scene has no rendered take"
        payload["source_asset_id"] = source_asset_id
        payload.pop("duration_ms", None)
        payload["prompt"] = _str(cue.get("prompt") or cue.get("purpose"), 200)
        payload["negative"] = "music, speech, voices"
        if cue.get("native_audio_policy") == "replace":
            if not block_id:
                return None, "replace re-scores a block's own take — no block covers this cue"
            payload["block_id"] = block_id
            payload["activate"] = "replace"
    # A local-only backend rendered BY the user's own machine (`local_ok`: the
    # desktop tier) must be claimed there too. "gpu" is the studio pod's queue,
    # and the pod refuses a local-only model without the owner's override — so a
    # desktop render queued there would wait for a pod and then fail on it.
    lane = "local" if ((be.get("local_only") or be.get("prefers_local")) and local_ok) \
        else "gpu"
    row = {"kind": be["job"], "lane": lane, "status": "queued",
           "priority": priority, "project_id": project_id, "episode_id": episode_id,
           "model_id": "%s-local" % be["model_key"],
           "payload": {k: v for k, v in payload.items() if v is not None}}
    return row, note


# Warm seconds of GPU per second of audio + a cold/overhead constant, from the
# measurements in CLAUDE.md ("Music", "SFX", "Video -> audio"). An ESTIMATE, and
# labelled as one wherever it is shown.
EST_GPU = {"ace-step": (15.0, 0.35), "music3": (30.0, 5.0),
           "stable-audio": (5.0, 0.3), "mmaudio": (20.0, 1.5),
           # upstream's RTX 4090 figure (RTF ~0.33) until the pod measures it
           "yue2": (20.0, 0.4)}


def estimate_gpu_s(backend, audio_ms):
    base, per = EST_GPU.get(backend, (10.0, 1.0))
    return _r(base + per * audio_ms / 1000.0)


def render_plan(sheet, cue_ids=None, kinds=None, *, retry_failed=False, local_ok=False):
    """Which cues a render pass would queue, and why each other one would not.
    Pure — the tools add the job rows and the confirm step."""
    want = set(cue_ids or []) or None
    kinds = set(kinds or []) or None
    todo, skipped = [], []
    for c in (sheet or {}).get("cues") or []:
        if want is not None and c.get("id") not in want:
            continue
        if kinds is not None and c.get("kind") not in kinds:
            continue
        st = c.get("status")
        if c.get("kind") == "silence":
            if want is not None:
                skipped.append({"id": c["id"], "why": "silence is not rendered"})
            continue
        if st in ("queued",):
            skipped.append({"id": c["id"], "why": "already rendering"})
            continue
        if st in ("rendered", "placed") and want is None:
            continue
        if st == "failed" and not retry_failed and want is None:
            skipped.append({"id": c["id"], "why": "failed last time — ask for it by id "
                                                  "or pass retry_failed"})
            continue
        if st == "native":
            if want is not None:
                skipped.append({"id": c["id"], "why": "carried by the take's own sound "
                                                      "(policy keep)"})
            continue
        be = BACKENDS.get(c.get("backend") or "")
        if be is None or not be["production"] or (be.get("local_only") and not local_ok):
            local = be is not None and be.get("local_only") and be["production"]
            skipped.append({"id": c["id"], "why": UNAVAILABLE.get(
                c.get("backend") or "",
                "%s runs only on your own machine" % c.get("backend") if local
                else "no backend")})
            continue
        if not be["job"]:
            skipped.append({"id": c["id"], "why": "import cue — attach an asset instead"})
            continue
        if _int(c.get("attempts")) >= MAX_ATTEMPTS:
            skipped.append({"id": c["id"], "why": "%d attempts already" % MAX_ATTEMPTS})
            continue
        prev, nxt = neighbours(sheet, c)
        head, tail = pads(c, prev, nxt)
        ms = render_ms(c["backend"], _int(c.get("end_ms")) - _int(c.get("start_ms")) + head + tail)
        todo.append({"id": c["id"], "kind": c["kind"], "backend": c["backend"],
                     "audio_ms": ms, "est_gpu_s": estimate_gpu_s(c["backend"], ms)})
    return {"cues": todo, "skipped": skipped,
            "audio_ms": sum(t["audio_ms"] for t in todo),
            "est_gpu_s": sum(t["est_gpu_s"] for t in todo)}


# -------------------------------------------------------------- placement ---

def _geom(clip):
    fade = {}
    for op in clip.get("ops") or []:
        if isinstance(op, dict) and op.get("op") == "fade":
            fade = {"in_ms": _int(op.get("in_ms")), "out_ms": _int(op.get("out_ms"))}
    return {"t_start_ms": _int(clip.get("t_start_ms")),
            "duration_ms": _int(clip.get("duration_ms")),
            "in_ms": _int(clip.get("in_ms")),
            "gain_db": _db1(_num(clip.get("gain_db"))),
            "fade_in_ms": fade.get("in_ms", 0), "fade_out_ms": fade.get("out_ms", 0),
            "track_id": clip.get("track_id")}


def placement_on(cue, timeline_id=None):
    """The cue's placement ON THIS CUT: `placements[timeline_id]` when the sheet
    keeps one record per cut, else the single `placement` when it names this cut
    (or names none — a sheet written before cuts were told apart), else {}.

    An episode can have several cuts. Undertow EP01 has Main (the v1 edit) and a
    re-rendered pass needs a cut of its own; a record naming Main's clip is not
    the new cut's, and reading it as one makes every cue "deleted from the cut by
    hand" there — skipped, so the new cut would get no music at all."""
    if not isinstance(cue, dict):
        return {}
    if timeline_id:
        per = (cue.get("placements") or {}).get(timeline_id)
        if per:
            return per
    pl = cue.get("placement") or {}
    if not timeline_id or not pl.get("timeline_id") or pl.get("timeline_id") == timeline_id:
        return pl
    return {}


def set_placement(cue, timeline_id, clip_id, geom):
    """Record where the cue landed on one cut, keeping every other cut's record.
    `placement` stays the most recent one (what the panels read)."""
    pls = dict(cue.get("placements") or {})
    old = cue.get("placement") or {}
    if old.get("timeline_id") and old["timeline_id"] != timeline_id \
            and old["timeline_id"] not in pls:
        pls[old["timeline_id"]] = old          # a sheet from before per-cut records
    rec = {"clip_id": clip_id, "timeline_id": timeline_id, "geom": geom}
    if timeline_id:
        pls[timeline_id] = rec
        cue["placements"] = pls
    cue["placement"] = rec
    return rec


def _same_geom(a, b):
    if not a or not b:
        return False
    for k in ("t_start_ms", "duration_ms", "in_ms", "fade_in_ms", "fade_out_ms"):
        if abs(_int(a.get(k)) - _int(b.get(k))) > 1:
            return False
    if abs(_num(a.get("gain_db")) - _num(b.get("gain_db"))) > 0.05:
        return False
    return a.get("track_id") == b.get("track_id") or not b.get("track_id")


def cue_clip(sheet, cue, *, asset_ms=None, asset_lufs=None):
    """The clip a placed cue becomes, on the cut's clock. -> (clip, note)."""
    prev, nxt = neighbours(sheet, cue)
    head, tail = pads(cue, prev, nxt, edit=True)
    a, b = cue.get("edit_start_ms"), cue.get("edit_end_ms")
    if a is None or b is None or b <= a:
        return None, "not on this cut"
    start = a - head
    in_ms = 0
    if start < 0:
        in_ms = -start
        start = 0
    dur = (b + tail) - start
    notes = []
    if asset_ms:
        end_ms = _int(asset_ms)
        quiet = cue_quiet(cue) if cue.get("kind") == "music" else None
        if quiet:
            # the music, not the file: an ending the model wrote early is silence
            end_ms = audible_end(quiet, asset_ms)
            lead = audible_offset(quiet, in_ms, dur, asset_ms)
            if lead > in_ms:
                notes.append("starts %.1fs into its render, past a quiet stretch"
                             % (lead / 1000.0))
                in_ms = lead
        room = end_ms - in_ms
        if room < dur:
            if room < (b - a) - LEN_TOL_MS:
                notes.append("the rendered cue is %.1fs short of its window" % (
                    ((b - a) - room) / 1000.0))
            dur = max(0, room)
    note = "; ".join(notes) or None
    if dur <= 0:
        return None, "the rendered cue is empty"
    fin = CROSSFADE_MS if head else _int(cue.get("fade_in_ms"))
    fout = _int(cue.get("fade_out_ms"))
    if cue.get("kind") == "music":
        # Music's out-edge is the TRANSITION's: a crossfade is exactly as long
        # as the overlap, a ring-out at least its tail, a cut only click-free.
        if tail and cue.get("transition") == "crossfade":
            fout = CROSSFADE_MS
        elif cue.get("transition") == "ring_out":
            fout = max(RING_OUT_MS, fout)
        elif cue.get("transition") == "cut":
            fout = CUT_FADE_MS
    fin = min(fin, dur // 2)
    fout = min(fout, dur - fin)
    clip = {"t_start_ms": start, "duration_ms": dur, "in_ms": in_ms,
            "out_ms": in_ms + dur, "gain_db": cue_gain_db(cue, asset_lufs),
            "ops": [{"op": "fade", "in_ms": fin, "out_ms": fout}],
            "label": "%s %s · %s" % (
                {"music": "♪", "ambience": "~", "sfx": "•"}.get(cue.get("kind"), ""),
                cue.get("scene_slug") or cue.get("id"),
                _str(cue.get("purpose"), 36) or cue.get("kind"))}
    return clip, note


def _free_slot(slots, start, end):
    for i, spans in enumerate(slots):
        if all(end <= s or start >= e for s, e in spans):
            spans.append((start, end))
            return i
    slots.append([(start, end)])
    return len(slots) - 1


def lane_speech(speech, plays, lane_clips=(), *, default_depth=None):
    """The speech windows ONE lane should duck under, each with its depth.

    Only where the lane has something playing: the placement used to hand
    every lane every line of the episode, so a lane holding a dozen cues was
    also ducked across the minutes it is silent, and fitting that curve into
    the editor's 64 points merged regions until 56% of Undertow's runtime sat
    ducked (audio-voice.md §4.2). A window's depth is the deepest margin of the
    cues it overlaps (`plays`: [(t0, t1, depth)] from this placement); a clip
    on the lane the placement does not own (placed by hand) still plays, at
    the default depth. Pure."""
    spans = [(a, b, d) for a, b, d in plays or []]
    owned = {(a, b) for a, b, _d in spans}
    for c in lane_clips or ():
        a = _int(c.get("t_start_ms"))
        b = a + max(0, _int(c.get("duration_ms")))
        if (a, b) not in owned:
            spans.append((a, b, None))
    reach_l, reach_r = DUCK["release_ms"], DUCK["attack_ms"]
    out = []
    for w in speech or []:
        w0, w1 = _int(w.get("t0_ms")), _int(w.get("t1_ms"))
        hit = [d for a, b, d in spans if a < w1 + reach_r and b > w0 - reach_l]
        if not hit:
            continue
        ds = [d for d in hit if d is not None]
        depth = max(ds) if ds else default_depth
        if len(ds) < len(hit) and default_depth is not None:
            depth = max(depth, abs(_num(default_depth)))
        out.append({**w, "depth_db": depth})
    return out


def placement_plan(sheet, cut, opts=None):
    """What placing the sheet on a cut would do — pure, so both the browser and
    the pod write the same timeline from the same sheet.

    cut: {tracks, clips, assets: {id: {duration_ms, meta}}, blocks, speech}
    opts: {detach_dialogue, duck, force, cue_ids, follow_takes}

    A clip the placement made and nobody touched is the placement's to move;
    one a person moved, trimmed, re-levelled or deleted is theirs — it is left
    alone and reported, never silently put back. Same rule `syncBlocksToTimeline`
    follows for block clips.
    """
    opts = opts or {}
    tracks = sorted(cut.get("tracks") or [], key=lambda t: (t.get("kind") != "video",
                                                            _int(t.get("idx"))))
    clips = cut.get("clips") or []
    assets = cut.get("assets") or {}
    clip_by_id = {c.get("id"): c for c in clips}
    roles = {t["id"]: lane_role(t, clips, assets) for t in tracks}
    vt = [t for t in tracks if t.get("kind") == "video"]
    pic_track = vt[0] if vt else None
    pictures = pictures_of(tracks, clips)
    want = set(opts.get("cue_ids") or []) or None
    plan = {"lanes": [], "detach": [], "insert": [], "update": [], "keep": [],
            "skipped": [], "automation": [], "notes": []}

    lanes = {}
    for t in tracks:
        r = roles.get(t["id"])
        if r in ROLES:
            lanes.setdefault(r, []).append(t)

    # ---- dialogue: the picture's own sound on a lane of its own ------------
    levels = cut.get("levels") or {}
    plan["detach_gain"] = {}
    unmeasured = estimated = 0
    voice = cut.get("voice") or {}
    if opts.get("detach_dialogue", True) and pic_track is not None \
            and not pic_track.get("muted"):
        for p in pictures:
            if not p["audio_detached"] and not p["linked_clip_id"]:
                plan["detach"].append(p["clip_id"])
                v = voice.get(p.get("block_id"))
                lv = levels.get(p.get("asset_id"))
                # a block the cut KNOWS is silent is levelled as a bed; one it
                # knows nothing about keeps the dialogue rule, as it always did
                speaks = bool(v and v.get("speaks"))
                g = bed_gain_db(lv) if (v is not None and not speaks) \
                    else dialogue_gain_db(lv, (v or {}).get("offset", 0.0), estimate=speaks)
                if g is None:
                    unmeasured += 1
                else:
                    if speaks and (lv or {}).get("speech_lufs") is None:
                        estimated += 1
                    if g:
                        plan["detach_gain"][p["clip_id"]] = g
        if unmeasured:
            plan["notes"].append(
                "%d dialogue clip(s) keep their level — their takes' speech loudness "
                "was never measured (re-review them to level them)" % unmeasured)
        if estimated:
            plan["notes"].append(
                "%d dialogue clip(s) levelled from the whole-take reading — their lines "
                "were too short to meter" % estimated)
        if plan["detach"] and not lanes.get("dialogue"):
            plan["lanes"].append({"role": "dialogue", "slot": 0,
                                  "name": LANE_NAME["dialogue"], "create": True})
    elif pic_track is not None and pic_track.get("muted"):
        plan["notes"].append("the picture lane is muted (a locked master track) — "
                             "its sound was not moved to a dialogue lane")

    # ---- a detached half follows its picture's take (opt-in: follow_takes) --
    # The browser's take sync repoints VIDEO-lane clips only, so a half this
    # placement detached goes on playing the take it was cut from once the
    # block moves to another: a lip-sync break on a corrected take, and a
    # re-scored take (`bed_replace`) whose new sound never reaches the mix
    # (audio-voice.md §5.3). `check_mix` reports it as DIALOGUE_TAKE always;
    # it is only MOVED when asked, because it changes what an existing cut plays.
    plan["repoint"] = []
    if opts.get("follow_takes"):
        gate = ((sheet or {}).get("mix") or {}).get("gate") or {}
        gated = {cid for r in (gate.get(cut.get("timeline_id")) or {}).values()
                 for cid in (r or {}).get("pieces") or []}
        for p in pictures:
            half = clip_by_id.get(p.get("linked_clip_id")) if p["audio_detached"] else None
            if not half or not p.get("asset_id") or half.get("asset_id") == p["asset_id"]:
                continue
            if half.get("id") in gated:
                plan["skipped"].append({"id": "clip:%s" % half["id"], "why": (
                    "its dialogue clip was gated against the take it plays — delete the "
                    "gated pieces and place again to follow the new take")})
                continue
            pic = clip_by_id.get(p["clip_id"]) or {}
            v = voice.get(p.get("block_id"))
            lv = levels.get(p["asset_id"])
            speaks = bool(v and v.get("speaks"))
            g = bed_gain_db(lv) if (v is not None and not speaks) \
                else dialogue_gain_db(lv, (v or {}).get("offset", 0.0), estimate=speaks)
            plan["repoint"].append({"clip_id": half["id"], "block_id": p.get("block_id"),
                                    "patch": {"asset_id": p["asset_id"],
                                              "t_start_ms": p["t_start_ms"],
                                              "duration_ms": p["duration_ms"],
                                              "in_ms": p["in_ms"], "out_ms": pic.get("out_ms"),
                                              "gain_db": g if g is not None else 0.0}})
            if g is None:
                plan["notes"].append("a dialogue clip now follows a take whose loudness was "
                                     "never measured — it plays at 0 dB until reviewed")

    # ---- cues -> clips -------------------------------------------------------
    slots = {r: [[] for _ in lanes.get(r, [])] for r in ("music", "ambience", "sfx")}
    for r in slots:
        for i, t in enumerate(lanes.get(r, [])):
            for c in clips:
                if c.get("track_id") == t["id"]:
                    s = _int(c.get("t_start_ms"))
                    slots[r][i].append((s, s + _int(c.get("duration_ms"))))
    items = []
    for cue in sorted((sheet or {}).get("cues") or [],
                      key=lambda c: (_int(c.get("edit_start_ms") if c.get("edit_start_ms")
                                          is not None else c.get("start_ms")),
                                     str(c.get("id")))):
        if want is not None and cue.get("id") not in want:
            continue
        kind = cue.get("kind")
        if kind not in KIND_ROLE:
            continue
        if cue.get("backend") == "import" and cue.get("status") == "native":
            continue
        if kind in ("ambience", "sfx") and cue.get("native_audio_policy") != "sweeten":
            if cue.get("asset_id"):
                why = ("it re-scored the block's own take — nothing to place"
                       if cue.get("native_audio_policy") == "replace"
                       else "policy is keep — the take's own sound covers it")
                plan["skipped"].append({"id": cue["id"], "why": why})
            continue
        if not cue.get("asset_id"):
            if want is not None:
                plan["skipped"].append({"id": cue["id"], "why": "not rendered yet"})
            continue
        if cue.get("edit_note") == "split or re-ordered on this cut":
            plan["skipped"].append({"id": cue["id"], "why": "its scene is split or "
                                    "re-ordered on this cut — place it by hand"})
            continue
        a = assets.get(cue["asset_id"]) or {}
        lufs = cue_lufs(cue)
        # the cue records its render's length when it lands; a cue not yet on the
        # cut has no clip, so its asset is not among the cut's
        clip, note = cue_clip(sheet, cue, asset_ms=a.get("duration_ms") or cue.get("asset_ms"),
                              asset_lufs=lufs)
        if clip is None:
            plan["skipped"].append({"id": cue["id"], "why": note})
            continue
        if note:
            plan["notes"].append("%s: %s" % (cue["id"], note))
        items.append((cue, clip))

    # (role, lane index) -> [(t0, t1, duck depth)]: what each lane will play,
    # so a lane ducks only under the speech it plays over, by each cue's own
    # margin (duck_depth_db).
    on_lane = {}

    def _plays(role, lane_i, cue, t0, dur):
        on_lane.setdefault((role, lane_i), []).append(
            (_int(t0), _int(t0) + max(0, _int(dur)),
             duck_depth_db(cue, cue_lufs(cue)) if role == "music" else None))

    lane_index = {t["id"]: (r, i) for r in lanes for i, t in enumerate(lanes[r])}
    for cue, clip in items:
        role = KIND_ROLE[cue["kind"]]
        placed = placement_on(cue, cut.get("timeline_id"))
        existing = clip_by_id.get(placed.get("clip_id")) if placed.get("clip_id") else None
        if existing is not None:
            li = lane_index.get(existing.get("track_id"))
            if li is not None:
                keep_geom = not _same_geom(_geom(existing), placed.get("geom")) \
                    and not opts.get("force")
                src = existing if keep_geom else clip
                _plays(li[0], li[1], cue, src.get("t_start_ms"), src.get("duration_ms"))
            now_geom = _geom(existing)
            mine = _same_geom(now_geom, placed.get("geom"))
            if not mine and not opts.get("force"):
                plan["keep"].append({"id": cue["id"], "clip_id": existing["id"],
                                     "why": "moved, trimmed or re-levelled by hand — kept"})
                continue
            patch = {}
            for k in ("t_start_ms", "duration_ms", "in_ms", "out_ms", "gain_db", "ops",
                      "label"):
                if clip[k] != existing.get(k):
                    patch[k] = clip[k]
            if existing.get("asset_id") != cue["asset_id"]:
                patch["asset_id"] = cue["asset_id"]
            if patch:
                plan["update"].append({"id": cue["id"], "clip_id": existing["id"],
                                       "track_id": existing.get("track_id"),
                                       "patch": patch})
            continue
        if placed.get("clip_id") and not opts.get("force"):
            plan["skipped"].append({"id": cue["id"], "why": "its clip was deleted from "
                                    "the cut by hand — pass force to put it back"})
            continue
        slot = _free_slot(slots[role], clip["t_start_ms"],
                          clip["t_start_ms"] + clip["duration_ms"])
        _plays(role, slot, cue, clip["t_start_ms"], clip["duration_ms"])
        plan["insert"].append({"id": cue["id"], "role": role, "slot": slot,
                               "clip": dict(clip, asset_id=cue["asset_id"])})

    have = {r: len(lanes.get(r, [])) for r in ROLES}
    for r in ("music", "ambience", "sfx"):
        need = len(slots[r])
        for s in range(have[r], need):
            plan["lanes"].append({"role": r, "slot": s,
                                  "name": LANE_NAME[r] if s == 0 else "%s %d" % (LANE_NAME[r], s + 1),
                                  "create": True})

    # ---- ducking ---------------------------------------------------------------
    if opts.get("duck", True):
        speech = cut.get("speech") or []
        dlane = lanes.get("dialogue", [None])[0] if lanes.get("dialogue") else None
        duck_under = ("dialogue", 0) if (dlane is not None or any(
            l["role"] == "dialogue" for l in plan["lanes"])) else ("picture", 0)
        auto = (sheet or {}).get("mix", {}).get("auto") or {}
        for r in ("music", "ambience"):
            depth = DUCK["depth_db"] if r == "music" else DUCK["ambience_depth_db"]
            for s in range(len(slots[r])):
                t = lanes.get(r, [])[s] if s < len(lanes.get(r, [])) else None
                ducked = [cue for cue, _c in items if KIND_ROLE[cue["kind"]] == r
                          and cue.get("duck")]
                if not ducked and t is None:
                    continue
                base = _num((t or {}).get("gain_db"))
                win = lane_speech(speech, on_lane.get((r, s)) or [],
                                  [c for c in clips if t is not None
                                   and c.get("track_id") == t["id"]],
                                  default_depth=depth)
                pts = duck_points(win, base_db=base, depth_db=depth) if win else []
                cur = (t or {}).get("automation") or []
                if t is not None and cur and auto.get(t["id"]) != points_sig(cur) \
                        and not opts.get("force"):
                    plan["keep"].append({"id": "lane:%s" % t["id"], "clip_id": None,
                                         "why": "this lane's automation was drawn by hand — kept"})
                    continue
                if not ducked:
                    continue
                plan["automation"].append({"role": r, "slot": s,
                                           "track_id": (t or {}).get("id"),
                                           "duck_under": duck_under[0], "points": pts})
    return plan


# ----------------------------------------------------------------- checks ---

def _overlap(a0, a1, b0, b1):
    return max(0, min(a1, b1) - max(a0, b0))


def check_mix(sheet, cut, *, master=None, locked_blocks=()):
    """Structural problems a person should hear about before a render: two
    music sources at once, a sound the take already carries placed again,
    dialogue that drifted off its picture, cues that no longer match the cut.
    Signal checks (clipping, loudness, masking) need the rendered audio and
    live in reviewer/mix_qa.py.
    """
    tracks = cut.get("tracks") or []
    clips = cut.get("clips") or []
    assets = cut.get("assets") or {}
    roles = {t["id"]: lane_role(t, clips, assets) for t in tracks}
    by_track = {t["id"]: t for t in tracks}
    audible = {}
    solo = any(t.get("solo") for t in tracks)
    for t in tracks:
        audible[t["id"]] = (not t.get("muted")) and (not solo or bool(t.get("solo")))
    issues = []
    cues = (sheet or {}).get("cues") or []
    by_clip = {}
    for c in cues:
        pid = placement_on(c, cut.get("timeline_id")).get("clip_id")
        if pid:
            by_clip[pid] = c

    def add(code, sev, at, end, msg, cue_id=None):
        issues.append({"code": code, "severity": sev, "at_ms": _int(at),
                       "end_ms": _int(end), "cue_id": cue_id, "message": msg})

    if solo:
        # Solo is GLOBAL in the render as in the preview (worker/mix.py), and every check
        # below skips a lane it cannot hear — so a solo left on from a listen hid the
        # whole report: EP01 v2 (2026-09-28) checked CLEAN with its Music lane soloed and
        # exported a music-only master whose dialogue and effects stems were -70 LUFS.
        # Say what the solo silences instead of reporting on what is left.
        def _sounds(t):
            mine = [c for c in clips if c.get("track_id") == t["id"]]
            if t.get("kind") == "video":
                return any(not c.get("audio_detached") for c in mine)
            return bool(mine)
        soloed = [t.get("name") or t["id"] for t in tracks if t.get("solo")]
        silenced = [t.get("name") or t["id"] for t in tracks
                    if not t.get("solo") and not t.get("muted") and _sounds(t)]
        if silenced:
            end = max((_int(c.get("t_start_ms")) + _int(c.get("duration_ms")) for c in clips),
                      default=0)
            add("SOLO_ACTIVE", "high", 0, end,
                "%s soloed — a render hears only the soloed lane%s, so %s %s silent in the "
                "export and its stems; un-solo before rendering"
                % (", ".join(soloed), "" if len(soloed) == 1 else "s", ", ".join(silenced),
                   "is" if len(silenced) == 1 else "are"))
    music = [c for c in clips if roles.get(c.get("track_id")) == "music"
             and audible.get(c.get("track_id"))]
    master_id = (master or {}).get("asset_id")
    mclips = [c for c in music if master_id and c.get("asset_id") == master_id]
    cue_clips = [c for c in music if c.get("id") in by_clip]
    for mc in mclips:
        m0 = _int(mc.get("t_start_ms"))
        m1 = m0 + _int(mc.get("duration_ms"))
        for cc in cue_clips:
            c0 = _int(cc.get("t_start_ms"))
            c1 = c0 + _int(cc.get("duration_ms"))
            ov = _overlap(m0, m1, c0, c1)
            if ov > 500:
                add("DOUBLED_MUSIC", "high", max(m0, c0), min(m1, c1),
                    "the storyboard's score clip and cue %s play at once — mute one"
                    % by_clip[cc["id"]]["id"], by_clip[cc["id"]]["id"])
    pictures = pictures_of(tracks, clips)
    locked = set(locked_blocks or ())
    for p in pictures:
        if p["block_id"] not in locked:
            continue
        p0 = p["t_start_ms"]
        p1 = p0 + p["duration_ms"]
        for cc in cue_clips:
            c0 = _int(cc.get("t_start_ms"))
            if _overlap(p0, p1, c0, c0 + _int(cc.get("duration_ms"))) > 500:
                add("MUSIC_OVER_LOCKED", "high", max(p0, c0), p1,
                    "cue %s plays over a block whose take has the master track baked in"
                    % by_clip[cc["id"]]["id"], by_clip[cc["id"]]["id"])
    for c in cues:
        if c.get("kind") not in ("ambience", "sfx"):
            continue
        clip = next((x for x in clips if x.get("id") ==
                     placement_on(c, cut.get("timeline_id")).get("clip_id")), None)
        if clip is not None and c.get("native_audio_policy") == "keep" \
                and audible.get(clip.get("track_id")):
            s = _int(clip.get("t_start_ms"))
            add("DOUBLED_%s" % c["kind"].upper(), "medium", s, s + _int(clip.get("duration_ms")),
                "cue %s is placed but its policy says the take already carries "
                "this sound — it is playing twice" % c["id"], c["id"])
    pic_by_id = {p["clip_id"]: p for p in pictures}
    pic_track_id = pictures and next((c.get("track_id") for c in clips
                                      if c.get("id") == pictures[0]["clip_id"]), None)
    for c in clips:
        tr = by_track.get(c.get("track_id")) or {}
        if tr.get("kind") != "audio" or not audible.get(c.get("track_id")):
            continue
        s = _int(c.get("t_start_ms"))
        e = s + _int(c.get("duration_ms"))
        link = pic_by_id.get(c.get("linked_clip_id"))
        if link is not None:
            if link.get("asset_id") and c.get("asset_id") != link["asset_id"]:
                add("DIALOGUE_TAKE", "medium", s, e,
                    "a dialogue clip plays another take than its picture — place the cues "
                    "again with follow_takes to repoint it")
            if abs(link["t_start_ms"] - s) > 42 or abs(link["in_ms"] - _int(c.get("in_ms"))) > 42:
                add("DIALOGUE_SYNC", "high", s, e,
                    "a dialogue clip has drifted %dms off its picture"
                    % (s - link["t_start_ms"] + link["in_ms"] - _int(c.get("in_ms"))))
            continue
        for p in pictures:
            if p["asset_id"] != c.get("asset_id") or p["audio_detached"]:
                continue
            if not audible.get(pic_track_id):
                continue
            if _overlap(p["t_start_ms"], p["t_start_ms"] + p["duration_ms"], s, e) > 200:
                add("DOUBLED_DIALOGUE", "high", max(s, p["t_start_ms"]), e,
                    "a take's sound plays from its picture AND from an audio lane")
    for c in cues:
        pl = placement_on(c, cut.get("timeline_id"))
        if not pl.get("clip_id"):
            continue
        clip = next((x for x in clips if x.get("id") == pl["clip_id"]), None)
        if clip is None:
            add("CUE_REMOVED", "low", c.get("edit_start_ms") or 0, c.get("edit_end_ms") or 0,
                "cue %s was placed and its clip is gone from the cut" % c["id"], c["id"])
            continue
        if c.get("edit_start_ms") is not None and _same_geom(_geom(clip), pl.get("geom")):
            prev, _nxt = neighbours(sheet, c)
            head, _tail = pads(c, prev, _nxt, edit=True)
            # Where the asset's own t=0 sits, against where the cue wants it — asked of cue_clip,
            # the placement's own function, while the clip plays the render the cue names. A render
            # that opens on silence is placed ON its scene with in_ms past the quiet stretch
            # (audible_offset), and re-deriving without it read that trim as drift: Undertow EP01
            # (2026-09-24) flagged BARGE_REUNION -3.2 s and DROWNED_LINE_RIDE -7.7 s, both on time.
            want = _int(c["edit_start_ms"]) - head
            if clip.get("asset_id") == c.get("asset_id"):
                a = assets.get(c.get("asset_id")) or {}
                exp, _n = cue_clip(sheet, c, asset_ms=a.get("duration_ms") or c.get("asset_ms"))
                if exp is not None:
                    want = _int(exp["t_start_ms"]) - _int(exp["in_ms"])
            drift = (_int(clip.get("t_start_ms")) - _int(clip.get("in_ms"))) - want
            if abs(drift) > 250:
                add("CUE_DRIFT", "medium", clip.get("t_start_ms"), _int(clip.get("t_start_ms"))
                    + _int(clip.get("duration_ms")),
                    "cue %s sits %.1fs off its scene on this cut — place the cues again"
                    % (c["id"], drift / 1000.0), c["id"])
    music_cues = [c for c in cues if c.get("kind") in ("music", "silence")]
    music_cues.sort(key=lambda c: _int(c.get("start_ms")))
    for i in range(1, len(music_cues)):
        p, n = music_cues[i - 1], music_cues[i]
        if p.get("kind") == "music" and n.get("kind") == "music" \
                and p.get("transition") == "cut" \
                and abs(_int(p.get("intensity")) - _int(n.get("intensity"))) >= 3:
            add("ABRUPT_CUE", "low", n.get("edit_start_ms") or n.get("start_ms"),
                n.get("edit_start_ms") or n.get("start_ms"),
                "a hard cut from intensity %d to %d between %s and %s"
                % (_int(p.get("intensity")), _int(n.get("intensity")), p["id"], n["id"]),
                n["id"])
    for c in cues:
        if c.get("needs_review"):
            add("NEEDS_REVIEW", "low", c.get("edit_start_ms") or c.get("start_ms") or 0,
                c.get("edit_end_ms") or c.get("end_ms") or 0,
                "%s: %s" % (c["id"], c["needs_review"]), c["id"])
    for m in gate_breaks(sheet, cut):
        add("GATE_BROKEN", m["severity"], m["at_ms"], m["end_ms"], m["message"])
    issues.sort(key=lambda x: (x["at_ms"], x["code"]))
    return issues


def gate_breaks(sheet, cut):
    """Gated dialogue that stopped being ONE clip (handlers/cues.apply_gate).

    The gate splits a dialogue clip into pieces that tile it; only the first
    keeps the link to the picture, because a link is a pair. So a move or a
    trim of the picture carries the first piece and leaves the rest — the
    line's tail then plays somewhere else, or twice over itself — and nothing
    else in this report can see it: every piece is still in sync with nothing
    or with its picture. A deleted piece is noted too; it may have held the
    line. Pure."""
    rec = (((sheet or {}).get("mix") or {}).get("gate") or {}).get(cut.get("timeline_id")) or {}
    rows = {c.get("id"): c for c in cut.get("clips") or []}
    out = []
    for g in rec.values():
        pieces = [rows.get(i) for i in g.get("pieces") or []]
        if not pieces or pieces[0] is None:
            continue                 # the clip itself is gone: nothing to line up
        s0 = _int(pieces[0].get("t_start_ms"))
        live = [p for p in pieces if p is not None]
        e0 = max(_int(p.get("t_start_ms")) + _int(p.get("duration_ms")) for p in live)
        broken = any(p.get("track_id") != pieces[0].get("track_id") for p in live) or any(
            abs(_int(b.get("t_start_ms")) - _int(a.get("t_start_ms")) - _int(a.get("duration_ms")))
            > 42 for a, b in zip(pieces, pieces[1:]) if a is not None and b is not None)
        if broken:
            out.append({"severity": "high", "at_ms": s0, "end_ms": e0,
                        "message": "a gated dialogue clip's pieces no longer line up — the first "
                                   "follows its picture and the rest do not; undo the move or "
                                   "trim, or line the pieces up again by hand"})
        elif len(live) < len(pieces):
            out.append({"severity": "low", "at_ms": s0, "end_ms": e0,
                        "message": "%d piece(s) of a gated dialogue clip were deleted — if one "
                                   "held the line, the line is gone" % (len(pieces) - len(live))})
    return out


# ------------------------------------------------------------ summaries ---

def summary(sheet):
    """Counts a tool or a header can say in one line."""
    by = {}
    for c in (sheet or {}).get("cues") or []:
        k = "%s:%s" % (c.get("kind"), c.get("status"))
        by[k] = by.get(k, 0) + 1
    review = sum(1 for c in (sheet or {}).get("cues") or [] if c.get("needs_review"))
    return {"cues": len((sheet or {}).get("cues") or []), "by": by, "needs_review": review}
