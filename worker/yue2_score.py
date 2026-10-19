"""YuE2 scores — the native two-voice ABC the model reads, written and checked
in plain Python (no model, no torch).

WHY A SCORE AND NOT A PROMPT. YuE2 plans a song as symbolic music before it
renders audio: an ABC score with two monophonic voices, `Vocal` (the sung
melody, carrying the quoted chord symbols) and `Ins` (an instrumental theme),
at a stated tempo, meter and key. `YuE2GenerateMusic` takes that score as an
INPUT, so a score written here is a plan the model renders rather than one it
invents — and that is the whole reason this family is worth having beside
ACE-Step: a theme written ONCE can be restated, retimed and reharmonised
across every cue of an episode, and the restatement is checkable as symbols.

THE VOCAL-SILENT RECIPE (COSTU-59). YuE2 has no instrumental mode — its
request fields are style, lyrics, abc, seed and sampling, and upstream users
report vocals leaking through on roughly half of attempts. What IS
expressible: a score whose `Vocal` voice rests for every bar while still
carrying the harmony (native chord symbols sit on `Vocal` even when it rests),
lyrics that are bare section tags with no sung words, and a style with no
singer in it. `compose_cue` writes exactly that, and the render is then gated
by listening for words (`handlers/music`), because a recipe is not a guarantee.

THE LENGTH IS THE SCORE'S. There is no duration argument: the semantic stage
writes 25 tokens a second until the score's music ends or `max_duration` cuts
it. Upstream's own demos land at 0.95-1.00x the score's nominal length, so a
cue is composed at its window length (bars = window x BPM / 60 / beats per
bar, rounded UP) and the cap sits a little past it, so a normal ending is
never cut and a runaway one is.

The dialect rules are the vendored validator's (`yue2_abc_tools`, Apache-2.0,
upstream's own): `X:1`/`T:` header, `L:1/32`, the two exact `V:` lines, groups
of one to four bars per voice, `% section` comments, the native chord
vocabulary, and nothing it would reject. Every score this module returns has
been parsed by it — a score the validator refuses is a render that dies (or,
worse, renders something else) several minutes into a GPU job.

Pure: no I/O. Deterministic: the same inputs give byte-identical text.
"""
import hashlib
import math
import re

import yue2_abc_tools as T

UNIT = 32                      # L:1/32 — a 4/4 bar is 32 units, a quarter note 8
VOICE_LINES = ('V: Vocal clef=treble name="Vocal Melody" snm="Vocal"',
               'V: Ins clef=treble name="Ins Melody" snm="Inst."')
MIN_BARS = 3                   # the semantic stage floors at 200 tokens (8 s)
MAX_BARS = 240
LENGTH_SLACK = 1.12            # cap = nominal x this + CAP_PAD_S
CAP_PAD_S = 2.0
MAX_DURATION_S = 360.0         # the reference runtime's semantic ceiling
FRAMES_PER_SECOND = 25         # 25 semantic tokens = 1 s of audio

_LETTERS = "CDEFGAB"
_KEY_WORDS = re.compile(r"^\s*([A-Ga-g])\s*(#|b|sharp|flat)?\s*(m|min|minor|maj|major)?\s*$",
                        re.I)


class ScoreError(ValueError):
    """A score this module cannot write or accept, said in words."""


# ------------------------------------------------------------------ keys ---

def key_code(text):
    """'D minor' / 'Dm' / 'd min' / 'F# major' / 'Bb' -> the K: value the
    validator accepts ('Dm', 'F#', 'Bb'). Unknown -> ScoreError."""
    s = (text or "").strip()
    if s in T.KEYS:
        return s
    m = _KEY_WORDS.match(s.replace("♯", "#").replace("♭", "b"))
    if not m:
        raise ScoreError(f"unsupported key {text!r} — write e.g. 'D minor' or 'Bb major'")
    root = m.group(1).upper()
    acc = (m.group(2) or "").lower()
    acc = "#" if acc in ("#", "sharp") else ("b" if acc in ("b", "flat") else "")
    minor = (m.group(3) or "").lower() in ("m", "min", "minor")
    code = root + acc + ("m" if minor else "")
    if code not in T.KEYS:
        raise ScoreError(f"unsupported key {text!r} ({code!r} is not a standard K: key)")
    return code


def is_minor(code):
    return code.endswith("m")


def _tonic_letter(code):
    return code[0]


def _keysig(code):
    return T.key_accidentals(code)


# ---------------------------------------------------------------- pitches ---
# A pitch here is (letter, octave, alteration) — spelled, not a MIDI number,
# because ABC spells: in D minor the raised seventh is C-sharp, never D-flat.
# Octave 4 is ABC's uppercase C..B (C4 = MIDI 60).

def _degree(code, degree, octave, raise_=0):
    """Scale degree (0 = tonic) of `code`'s natural scale -> (letter, octave, alt)."""
    t = _LETTERS.index(_tonic_letter(code))
    idx = t + degree
    letter = _LETTERS[idx % 7]
    octv = octave + idx // 7
    return letter, octv, _keysig(code)[letter] + raise_


def _token(pitch, units, state, code):
    """One ABC note token, with an accidental only where the key signature and
    this bar's running accidentals would otherwise sound something else. The
    native convention propagates an accidental BY LETTER across octaves for the
    rest of the bar, so `state` is per letter, not per pitch."""
    letter, octv, alt = pitch
    current = state.get(letter, _keysig(code)[letter])
    acc = ""
    if alt != current:
        acc = {0: "=", 1: "^", -1: "_", 2: "^^", -2: "__"}[alt]
        state[letter] = alt
    name = letter.lower() if octv >= 5 else letter
    marks = "'" * (octv - 5) if octv >= 5 else "," * (4 - octv)
    return f"{acc}{name}{marks}{_units(units)}"


def _units(units):
    if units not in T.DURATIONS:
        raise ScoreError(f"{units} is not a native duration")
    return "" if units == 1 else str(units)


# ------------------------------------------------------------------ chords ---
# Degree -> chord, in the native vocabulary only (see yue2_abc_tools.QUALITIES).
# A minor key's dominant is major (the raised seventh), as harmonic minor has it.

def _chord_root(code, degree):
    letter, _, alt = _degree(code, degree, 4)
    return letter + {0: "", 1: "#", -1: "b", 2: "##", -2: "bb"}[alt]


def chord_name(code, roman):
    """'i', 'VI', 'V7', 'Vsus', 'iv', 'VII', 'III', 'iio' ... -> 'Dm', 'Bb',
    'A7', 'A7sus4', 'Gm', 'C', 'F', 'Edim' in D minor."""
    base = roman.rstrip("7").replace("sus", "").replace("o", "")
    table = {"i": 0, "ii": 1, "iii": 2, "iv": 3, "v": 4, "vi": 5, "vii": 6}
    deg = table.get(base.lower())
    if deg is None:
        raise ScoreError(f"unknown degree {roman!r}")
    root = _chord_root(code, deg)
    if "sus" in roman:
        return root + ("7sus4" if roman.endswith("7") or "sus" in roman else "sus4")
    if roman.endswith("o"):
        return root + "dim"
    minor = base.islower()
    if roman.endswith("7"):
        return root + ("m7" if minor else "7")
    return root + ("m" if minor else "")


def _midi(p):
    letter, octv, alt = p
    return 12 * (octv + 1) + T.NATURAL[letter] + alt


def _chord_tones(code, roman, octave):
    """Root, third and fifth of a degree chord, spelled, around `octave`.

    The root stays within a fourth of the tonic, either side, so a line moving
    i -> VII steps DOWN a tone (D -> C) instead of leaping up a seventh; stacked
    naively, every chord above the fourth degree would sit an octave too high and
    a bass line would jump on every change."""
    base = roman.rstrip("7").replace("sus", "").replace("o", "")
    deg = {"i": 0, "ii": 1, "iii": 2, "iv": 3, "v": 4, "vi": 5, "vii": 6}[base.lower()]
    if _midi(_degree(code, deg, octave)) - _midi(_degree(code, 0, octave)) > 5:
        octave -= 1
    root = _degree(code, deg, octave)
    third = _degree(code, deg + 2, octave)
    fifth = _degree(code, deg + 4, octave)
    if "sus" in roman:
        third = _degree(code, deg + 3, octave)
    elif is_minor(code) and deg == 4 and base.isupper():
        # the dominant's third is the raised seventh degree (C# in D minor)
        third = (third[0], third[1], third[2] + 1)
    return root, third, fifth


def _octave_up(p):
    return p[0], p[1] + 1, p[2]


# --------------------------------------------------------------- the cue ---

MOODS = ("tension", "drive", "grief", "tender", "calm")
_MOOD_WORDS = (
    ("grief", ("grief", "loss", "mourn", "elegy", "elegiac", "sacrifice")),
    ("tender", ("tender", "warmth", "intimate", "joy", "hope", "relief", "peace",
                "calm", "settle", "breathe", "drain", "truce", "resolve")),
    ("tension", ("dread", "warning", "ominous", "menace", "threat", "tension",
                 "tense", "tighten", "panic", "fear", "terror", "unresolv",
                 "without resolving", "cold", "friction", "urgent")),
)
# Degree cycles per mood, minor-key form; a major key uses the relative-major
# reading of the same romans (i -> vi's role is not needed: we stay diatonic).
PROGRESSIONS = {
    "tension": ["i", "i", "VI", "V"],
    "drive": ["i", "VII", "VI", "V"],
    "grief": ["i", "iv", "VI", "V"],
    "tender": ["i", "VI", "III", "VII"],
    "calm": ["i", "VI", "iv", "V"],
}
MAJOR_PROGRESSIONS = {
    "tension": ["I", "I", "vi", "V"],
    "drive": ["I", "V", "vi", "IV"],
    "grief": ["vi", "IV", "I", "V"],
    "tender": ["I", "vi", "IV", "V"],
    "calm": ["I", "IV", "vi", "V"],
}


def mood_of(purpose, intensity):
    text = (purpose or "").lower()
    found = next((m for m, words in _MOOD_WORDS if any(w in text for w in words)), None)
    if intensity >= 4 and found != "grief":
        return "drive"
    return found or "calm"


def motif_plan(purpose, intensity):
    """Where the theme is stated, read off the composer's own words for the cue.
    -> 'none' | 'end' | 'late' | 'mid' | 'twice'"""
    t = (purpose or "").lower()
    mentions = "motif" in t or "theme" in t
    if any(w in t for w in ("bare two-note", "answer with", "answer it", "final statement")):
        return "end"
    if any(w in t for w in ("firm", "broaden", "complete motif", "full statement",
                            "full ensemble", "statement of the")):
        return "twice"
    if any(w in t for w in ("emerge", "surface", "reveal", "appear", "let the motif",
                            "hint")):
        return "late"
    if any(w in t for w in ("withhold", "stay mostly out", "silence until",
                            "out of the conversation", "leave generous silence")):
        return "end" if mentions else "none"
    if mentions:
        return "mid"
    return "mid" if intensity >= 3 else "none"


def resolves(purpose, mood):
    t = (purpose or "").lower()
    if any(w in t for w in ("without resolving", "unresolv", "unanswered", "menace",
                            "dread", "tighten")):
        return False
    return mood in ("tender", "calm", "grief")


def bars_for(ms, bpm, beats_per_bar=4):
    """Whole bars covering `ms` at `bpm` — rounded UP, floored at MIN_BARS."""
    bar_ms = 60000.0 * beats_per_bar / float(bpm)
    return max(MIN_BARS, min(MAX_BARS, int(math.ceil(max(0, int(ms)) / bar_ms - 1e-9))))


def nominal_ms_for(bars, bpm, beats_per_bar=4):
    return int(round(bars * beats_per_bar * 60000.0 / float(bpm)))


def max_duration_s(nominal_ms):
    """The semantic cap for a score of this nominal length: past the end the
    model is expected to stop on its own; the cap only cuts a runaway."""
    s = nominal_ms / 1000.0 * LENGTH_SLACK + CAP_PAD_S
    s = min(MAX_DURATION_S, max(8.0 + CAP_PAD_S, s))
    return round(math.ceil(s / 0.04) * 0.04, 2)


def _section_names(bars):
    intro = max(1, int(round(bars * 0.2)))
    outro = max(1, int(round(bars * 0.2)))
    if intro + outro >= bars:
        intro, outro = 1, 1 if bars >= 3 else 0
    body = bars - intro - outro
    names = ["intro"] * intro + ["verse"] * body + ["outro"] * outro
    return names


def _pattern(intensity, tones, state, code, bar_no):
    """One bar of the Ins voice for an intensity, over a chord's tones."""
    root, third, fifth = tones
    if intensity <= 1:
        return _token(root, 32, state, code) if bar_no % 2 == 0 else "z32"
    if intensity == 2:
        return _token(root, 16, state, code) + _token(fifth, 16, state, code)
    if intensity == 3:
        up3 = _octave_up(third)
        return "".join(_token(p, 8, state, code) for p in (root, fifth, up3, fifth))
    if intensity == 4:
        seq = (root, root, fifth, root, root, root, fifth, root)
        return "".join(_token(p, 4, state, code) for p in seq)
    hi = _octave_up(root)
    seq = (root, hi, fifth, hi, root, hi, fifth, hi)
    return "".join(_token(p, 4, state, code) for p in seq)


def parse_motif(motif_abc, code, beats_per_bar=4):
    """A theme's motif — Ins-voice bars in the native dialect, e.g.
    'A8B8z16|D8F8z16|' (pitches relative to the key signature) — validated by
    composing it into a throwaway score. -> list of bar strings."""
    bars = [b.strip() for b in (motif_abc or "").strip().strip("|").split("|") if b.strip()]
    if not bars:
        return []
    if len(bars) > 8:
        raise ScoreError("a motif is at most 8 bars")
    probe = _render_score(code, 72, beats_per_bar,
                          [("intro", '"%s"z32' % chord_name(code, "i" if is_minor(code) else "I"), b)
                           for b in bars])
    try:
        T.parse_abc(probe)
    except T.AbcError as e:
        raise ScoreError(f"motif does not parse in the native dialect: {e}") from None
    return bars


def shift_octave(bar, n):
    """Move every note of an ABC bar by `n` octaves (case and marks)."""
    def one(m):
        if m.group("note") is None or m.group("note") == "z":
            return m.group(0)
        note, octs = m.group("note"), m.group("oct")
        octv = (4 if note.isupper() else 5) + octs.count("'") - octs.count(",") + n
        name = note.lower() if octv >= 5 else note.upper()
        marks = "'" * (octv - 5) if octv >= 5 else "," * (4 - octv)
        return f"{m.group('acc') or ''}{name}{marks}{m.group('duration')}{m.group('tie')}"
    return T.TOKEN.sub(one, bar)


def _render_score(code, bpm, beats_per_bar, rows):
    """rows: [(section, vocal_bar, ins_bar)] -> native ABC text, grouped at
    section changes and every four bars."""
    head = ["X:1", "T:", f"M:{beats_per_bar}/4", "L:1/32", f"Q:1/4={int(bpm)}",
            VOICE_LINES[0], VOICE_LINES[1], f"K:{code}"]
    out = list(head)
    i = 0
    last_section = None
    while i < len(rows):
        sec = rows[i][0]
        group = [rows[i]]
        j = i + 1
        while j < len(rows) and rows[j][0] == sec and len(group) < 4:
            group.append(rows[j])
            j += 1
        if sec != last_section:
            out.append(f"% {sec}")
            last_section = sec
        out.append("V: Vocal")
        out.append("|".join(r[1] for r in group) + "|")
        out.append("V: Ins")
        out.append("|".join(r[2] for r in group) + "|")
        i = j
    return "\n".join(out) + "\n"


def compose_cue(*, key="D minor", bpm=72, window_ms, intensity=3, purpose="",
                motif_abc=None, motif_chords=None, ending="crossfade",
                register=3, motif_shift=0, beats_per_bar=4):
    """A vocal-silent score for one cue.

    -> {"abc", "lyrics", "bars", "nominal_ms", "max_duration_s", "mood",
        "motif_at", "resolves", "sections"}

    `window_ms` is how long the music has to run (the cue's window plus its
    crossfade/ring-out pads). `register` is the octave the Ins line sits in
    (3 = the low piano/cello range the composer's evolution asks for under
    dialogue). `motif_chords` names the harmony under each motif bar
    (romans or chord names); without it the progression carries on under it.
    `motif_shift` moves the theme by whole octaves — the SAME notes, which is
    what keeps a restatement comparable to the theme it restates.
    """
    if beats_per_bar != 4:
        raise ScoreError("only 4/4 is composed here (the theme's meter)")
    code = key_code(key)
    bpm = int(bpm)
    if not 30 <= bpm <= 220:
        raise ScoreError(f"tempo {bpm} is outside 30-220 BPM")
    intensity = max(1, min(5, int(intensity or 3)))
    bars = bars_for(window_ms, bpm, beats_per_bar)
    mood = mood_of(purpose, intensity)
    where = motif_plan(purpose, intensity)
    motif = parse_motif(motif_abc, code) if motif_abc else []
    if motif and motif_shift:
        motif = [shift_octave(b, int(motif_shift)) for b in motif]
    if not motif:
        where = "none"
    resolve = resolves(purpose, mood)
    prog = (PROGRESSIONS if is_minor(code) else MAJOR_PROGRESSIONS)[mood]
    hr = 2 if intensity <= 2 else 1
    sections = _section_names(bars)

    romans = [prog[(b // hr) % len(prog)] for b in range(bars)]
    tonic = "i" if is_minor(code) else "I"
    if resolve:
        romans[-1] = tonic
        if bars >= 2 and romans[-2] == tonic:
            romans[-2] = "V" if is_minor(code) else "V"
    else:
        romans[-1] = "Vsus" if mood == "tension" else ("VI" if is_minor(code) else "vi")

    # Where the motif sits, clamped inside the cue.
    starts = []
    if motif:
        m = len(motif)
        intro = sections.count("intro")
        body = sections.count("verse")
        last = bars - m - (1 if ending == "ring_out" else 0)
        cand = {"end": [last],
                "late": [intro + int(body * 0.6)],
                "mid": [intro + max(0, body // 2 - 1)],
                "twice": [intro, intro + max(m, body // 2)]}.get(where, [])
        for s in cand:
            s = max(0, min(s, bars - m))
            if all(abs(s - x) >= m for x in starts):
                starts.append(s)
    motif_bar = {}
    for s in starts:
        for k, mb in enumerate(motif):
            motif_bar[s + k] = (mb, k)
            if motif_chords and k < len(motif_chords):
                ch = motif_chords[k]
                romans[s + k] = ch

    rows = []
    prev_chord = None
    for b in range(bars):
        rom = romans[b]
        name = rom if rom and rom[0] in _LETTERS else chord_name(code, rom)
        vocal = f'"{name}"z32' if name != prev_chord else "Z"
        prev_chord = name
        state = {}
        if b in motif_bar:
            ins = motif_bar[b][0]
        elif b == bars - 1 and ending == "ring_out":
            deg_tones = _chord_tones(code, rom, register) if rom[0] not in _LETTERS \
                else _chord_tones(code, tonic, register)
            ins = _token(deg_tones[0], 32, state, code)
        else:
            if rom and rom[0] in _LETTERS:
                tones = _chord_tones(code, tonic, register)
            else:
                tones = _chord_tones(code, rom, register)
            ins = _pattern(intensity, tones, state, code, b)
            if ins == "z32":
                ins = "Z"
        rows.append((sections[b], vocal, ins))

    text = _render_score(code, bpm, beats_per_bar, rows)
    rep = check(text)                            # never hand out a score we cannot parse
    if rep["vocal_notes"]:
        raise ScoreError("composed score has sung notes — this is a bug")
    order = []
    for s in sections:
        if not order or order[-1] != s:
            order.append(s)
    return {"abc": text, "lyrics": "\n".join(f"[{s}]" for s in order),
            "bars": bars, "nominal_ms": rep["nominal_ms"],
            "max_duration_s": max_duration_s(rep["nominal_ms"]),
            "mood": mood, "motif_at": [s for s in starts], "resolves": resolve,
            "sections": order, "key": code, "bpm": bpm, "intensity": intensity}


# --------------------------------------------------------------- checks ---

def check(abc):
    """Validate a score in the native dialect. -> summary dict; raises
    ScoreError with the validator's own words when it does not parse."""
    try:
        s = T.parse_abc(abc or "")
    except T.AbcError as e:
        raise ScoreError(f"not a native YuE2 score: {e}") from None
    voc, ins = s.voices["Vocal"], s.voices["Ins"]
    quarters = voc.time
    return {"bpm": s.bpm, "bars": len(voc.bars), "key": voc.keys[0][1] if voc.keys else None,
            "nominal_ms": int(round(float(quarters) * 60000.0 / s.bpm)),
            "vocal_notes": len(voc.notes), "ins_notes": len(ins.notes),
            "chords": len(voc.chords), "sha256": hashlib.sha256(abc.encode()).hexdigest()}


def silence_vocal(abc):
    """The same score with every sung note turned into a rest of the same
    length — chord symbols, the Ins theme, meters and keys untouched. This is
    how a MODEL-planned song score (YuE2GenerateABC) becomes an instrumental
    plan: the harmony it wrote is kept, the melody it would have sung is not."""
    source = T.parse_abc(abc)
    lines = abc.splitlines(keepends=True)
    for index, name in source.music_lines.items():
        if name != "Vocal":
            continue

        def transform(m):
            if m.group("note") is not None and m.group("note") != "z":
                return "z" + m.group("duration")
            return m.group(0)
        lines[index] = T.TOKEN.sub(transform, lines[index])
    out = "".join(lines)
    result = T.parse_abc(out)
    same = T.compare(source, result, ("Ins",))
    if not same["match"]:
        raise ScoreError(f"silencing the vocal changed the Ins theme: {same['differences']}")
    if result.voices["Vocal"].notes:
        raise ScoreError("silencing left sung notes in Vocal")
    if result.voices["Vocal"].chords != source.voices["Vocal"].chords:
        raise ScoreError("silencing changed the harmony")
    return out


def compare_theme(before, after, *, allow_tempo_change=False):
    """The revision contract's invariant check: is the Ins theme the same
    sounding notes (pitch, onset, duration) and meter grid? A reharmonisation
    passes; a changed melody, meter or (unless allowed) tempo does not."""
    try:
        a, b = T.parse_abc(before), T.parse_abc(after)
    except T.AbcError as e:
        raise ScoreError(f"not a native YuE2 score: {e}") from None
    return T.compare(a, b, ("Ins",), allow_tempo_change=allow_tempo_change)
