"""MiniMax H3 prompt compiler — the ONE place the official format is produced.
LLMs fill scenes/beats/bible rows upstream; this module compiles them
deterministically so format bugs are fixable in exactly one tested spot.

fmt_version 5 targets the official guides verbatim
(VIDEO_PROMPT_WRITING_GUIDE_ref_en + _base_en, stored in
director/knowledge/h3_official_*.md):

  Full-reference (r2v) output = six labeled sections:
    subject_definitions   <Subject/Picture/Audio N> labels + roles
    summary               [task types] + one-paragraph target description
    retention_analysis    per-label relationship markers
                          (fully_preserved / partially_preserved / fully_copy …)
    detailed_description  style opening, then [Shot 1] / [Shot N] At MM:SS.mmm
                          with subject labels, official camera grammar,
                          speaker IDs outside <d>, lyric cues
    overall_soundscape    ambience & physical sound only
    non_diegetic_music    audience-only score (N/A allowed)

  Base modes (t2v/i2v/flf) keep the three-field body; FL2VA additionally
  gets its alignment instruction line (flf_alignment_line helper).

Lip-sync policy for reused music (<Audio 1> fully_copy):
  lip_sync=True   a visible subject re-performs the lyric:
                  `<Subject 1> (S1) sings, <d>[English] …</d>`
  lip_sync=False  the documented no-new-speaker construction:
                  `When <Audio 1> reaches the phrase <d>…</d>, …` and every
                  mouth stays closed — beats still cut on the music.

Pure functions over plain dicts — no DB access — so golden tests pin the
format byte-for-byte. fmt_version bumps on any output change.
"""

import re

import image_prompt
import storyplan
import vocal_events as VE

FMT_VERSION = 32    # a storyboard is ONE page, staged first and bound by the vendor grammar (viewpoint, subject placement, shot order); short names and class nouns bind to their subject; no prose cut mid-word; a carried pose yields to the shot's own action; a group of one design is not "another person". 31: no name without a picture in positions or carried context; a design-language state clause only where the block is in that state; alarm colours only in an alarm
# 29: voice sources scrubbed from the sound field a clause at a time; "No …" dropped (A7)
# 28: vendor task types (audio reuse / audio reference / video continuation); voices cited at the line

# The two labels `full_prompt_text` puts the description behind — six-section
# form and three-field form. `with_triggers` needs them to find where the prose
# actually starts in an already-rendered prompt; neither is a substring of the
# other, so the search order is arbitrary.
_DESC_LABELS = ("detailed_description:", "integrated_multimodal_description:")

MEDIUM_LABEL = {
    "music_video": "music video",
    "film": "film",
    "series": "episode",
}

STYLE_OPENING = {
    "anime": "2D-animated anime",
    "cinematic": "live-action cinematic",
    "watercolor": "watercolor-animated",
    "retro": "vintage-film",
}


# ---- spoken numbers -------------------------------------------------------
# H3 mispronounces DIGIT forms and says spelled-out numbers correctly.
# Measured on AFTERLIGHT STATIC, same scene and window both times, only the
# digits changed: "08:14. 881 megahertz" came back as "Lotto at C-Tore, 880 on
# megahertz", while "oh eight fourteen. eight hundred eighty-one megahertz"
# transcribed as "Oh, 814, 881 megahertz" — the ASR normalising spoken words
# back to digits, which is only possible if the audio said them. THE-BOOK's
# dates ("March third. March eighteen.") were already words and always worked.
#
# Applied at COMPILE time, so a writer keeps typing "08:14" and the model still
# says it. Lines already written as words pass through untouched.
_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight",
         "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen",
         "sixteen", "seventeen", "eighteen", "nineteen"]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy",
         "eighty", "ninety"]
_ORDINAL = {"1": "first", "2": "second", "3": "third", "4": "fourth",
            "5": "fifth", "6": "sixth", "7": "seventh", "8": "eighth",
            "9": "ninth", "10": "tenth", "11": "eleventh", "12": "twelfth",
            "13": "thirteenth", "18": "eighteenth", "20": "twentieth",
            "21": "twenty-first", "30": "thirtieth"}


def _under_100(n: int) -> str:
    if n < 20:
        return _ONES[n]
    t, o = divmod(n, 10)
    return _TENS[t] + (f"-{_ONES[o]}" if o else "")


def number_words(n) -> str:
    """0-9999 as spoken English. 881 -> 'eight hundred eighty-one'. Pure."""
    n = int(n)
    if n < 100:
        return _under_100(n)
    if n < 1000:
        h, r = divmod(n, 100)
        return _ONES[h] + " hundred" + (f" {_under_100(r)}" if r else "")
    th, r = divmod(n, 1000)
    return _ONES[th] + " thousand" + (f" {number_words(r)}" if r else "")


def _time_words(h: str, m: str) -> str:
    """08:14 -> 'oh eight fourteen'; 21:00 -> 'twenty-one hundred'.

    A leading zero is spoken "oh", the way an operator reads a clock — which is
    also how the character who says these lines is written."""
    hh = ("oh " + _ONES[int(h)]) if h.startswith("0") and int(h) < 10 else _under_100(int(h))
    if int(m) == 0:
        return f"{hh} hundred"
    mm = ("oh " + _ONES[int(m)]) if int(m) < 10 else _under_100(int(m))
    return f"{hh} {mm}"


def speakable(text: str) -> str:
    """Digit forms in a SPOKEN line rewritten as words. Pure."""
    if not text:
        return text
    out = re.sub(r"\b(\d{1,2}):(\d{2})\b",
                 lambda m: _time_words(m.group(1), m.group(2)), text)
    out = re.sub(r"\b(\d{1,4})(st|nd|rd|th)\b",
                 lambda m: _ORDINAL.get(m.group(1),
                                        number_words(m.group(1)) + m.group(2)), out)
    return re.sub(r"\b\d{1,4}\b", lambda m: number_words(m.group(0)), out)


def _spoken(d) -> str:
    """A dialogue entry's WORDS — the vocal events stripped. `<d>…</d>` is what
    H3 lip-syncs, and "(sigh)" inside it is a word to mouth; the event is said
    as action instead (`_event_lead`)."""
    return VE.strip_events((d or {}).get("line") or "")


def _event_lead(d) -> str:
    """" sighs, then" / "" — the vocal events a line carries, as the action
    the character performs before the words. Inserted after the speaker's
    `(S1)` label so "<Subject 1> (S1) sighs, then says: …" reads as one
    clause, and the recorded line (which CONTAINS the sigh, on Breeze) is
    still bound to the same speaker."""
    ev = VE.event_prose(VE.events_in((d or {}).get("line") or ""))
    return f" {ev}, then" if ev else ""


def _ts(ms: int) -> str:
    """Official cut-time format: MM:SS.mmm."""
    s, ms = divmod(int(ms), 1000)
    m, s = divmod(s, 60)
    return f"{m:02d}:{s:02d}.{ms:03d}"


def _sentence(text: str) -> str:
    text = (text or "").strip()
    if text and text[-1] not in ".!?…":
        text += "."
    return text


def _clause(text: str) -> str:
    return (text or "").strip().rstrip(".!…")


def brief(text, limit: int = 160) -> str:
    """`text` shortened to at most `limit` characters, never inside a word.

    Three places cut prose with a bare `[:160]` / `[:180]` and sent the result
    to the model: the summary's "It opens as … and ends as …", a storyboard
    panel's definition, and the carried "preceding clip ended as …". Measured
    on one anime episode b0/b6 (2026-12-16): the summary read "Troopers
    pour up the switchb and ends as … dragging a second trooper down wit.",
    and the carried context "She keeps her hands open a". A half word is not a
    shorter instruction, it is a different one — and the cut usually lands
    mid-clause, so what survives describes an action that never completes.

    Whole sentences are kept while they use a fair share of the budget;
    otherwise the cut falls on the last clause break, then the last space.
    Pure; returns the text without its closing full stop, like `_clause`."""
    t = " ".join(str(text or "").split())
    if len(t) <= limit:
        return _clause(t)
    head = t[:limit + 1]
    ends = [m.end() for m in re.finditer(r"[.!?](?=\s)", head)]
    if ends and ends[-1] >= limit * 0.35:
        return _clause(head[:ends[-1]])
    for pat in (r"[,;:—](?=\s)", r"\s"):
        cuts = [m.start() for m in re.finditer(pat, head)]
        if cuts and cuts[-1] >= limit * 0.35:
            return head[:cuts[-1]].rstrip(" ,;:—-")
    return t[:limit].rstrip(" ,;:—-")


# Sentence openers that are never a name: safe to lowercase after "as".
_LEAD_WORDS = frozenset(
    "The A An Her His Their Its Two Three Four Both One Another Each Every Some "
    "Several She He They It In On At From With While When After Before Inside "
    "Outside Behind Under Over Through Across Then Now Still".split())


class CompileError(ValueError):
    pass


def _trigger_prefix(triggers, text: str) -> str:
    """`"tok, tok2, "` for the trigger tokens `text` does not already carry.

    A LoRA trigger is a token its author prepended at TRAINING time and kept out
    of the captions, so it appears nowhere in the prose the adapter learned and
    the adapter contributes nothing unless it is in the prompt — it loads
    cleanly, logs nothing and does nothing, which is the silent downgrade this
    codebase keeps naming.

    Substring containment is the same "already there" test `resolve()` uses for
    its model-level trigger. It is crude, and deliberately so: these tokens are
    invented strings precisely so they collide with nothing, and the failure it
    guards (the token twice) is worse than the one it risks.
    """
    out, seen = [], set()
    low = (text or "").lower()
    for t in (triggers or []):
        t = (t or "").strip().strip(",").strip()
        k = t.lower()
        if not t or k in seen or k in low:
            continue
        seen.add(k)
        out.append(t)
    return ", ".join(out) + ", " if out else ""


def with_triggers(text: str, triggers) -> str:
    """Put LoRA trigger tokens into an ALREADY-RENDERED prompt string.

    `compile_block` takes its tokens directly and needs none of this; the
    free-standing clip path (`handle_clip_gen`) does, because there the prompt
    is whatever the composer sent — plain prose, or the vendor envelope an
    enhance produced for an `h3`-format family.

    Which it is decides where the token can go. Stapled to the front of an
    envelope it lands above `subject_definitions:`, outside every field H3
    reads — the token is then present in the string and absent from the prompt,
    which is the worst of both. So it goes immediately after the description
    label when there is one, and at the front only when there is not.
    """
    text = text or ""
    pre = _trigger_prefix(triggers, text) if text.strip() else ""
    if not pre:
        return text
    for label in _DESC_LABELS:
        i = text.find(label)
        if i == -1:
            continue
        # Step over the label's own separator (newline for the six-section form,
        # a space for the three-field one) so the token opens the prose.
        j = i + len(label)
        while j < len(text) and text[j] in " \t\n":
            j += 1
        return text[:j] + pre + text[j:]
    return pre + text


# The vendor's own token for "there is none of this". Do NOT reach for it on
# `overall_soundscape`: the guide says `N/A` there means COMPLETE SILENCE and
# is only for when silence was asked for, where on `non_diegetic_music` it just
# means no score.
_NA = "N/A"
# Measured precedent for a terminal negation: H3 is the family this codebase
# records obeying one (the panel prompt's "no split screen, no lettering", and
# `cast_complete`'s close of the cast set). Kept to one sentence, at the end.
_NO_SPEECH = ("No character speaks, and there is no narration, voice-over or "
              "sung vocal anywhere in the clip.")
_SPEECH_MARKERS = ("says:", "<d>", "speaks", "dialogue:", "voice-over", "voiceover",
                   "narrat", "whispers", "shouts", "replies")
# The SPEAKING block's twin of `_NO_SPEECH`: the quoted lines are the whole of
# the dialogue, once each. "no other ... voice-over" rather than "no
# voice-over", so a line bound as an off-screen V.O. is not contradicted.
_ONLY_THE_LINES = ("The quoted lines are the only words spoken in the target video, "
                   "each exactly once — before, between and after them no one "
                   "talks, and there is no other murmuring, narration or "
                   "voice-over.")

# PROMPT ARMS (`params.prompt_arms`) — the A/B levers of research/maestro2/
# director-prompting.md A2 and A8, each OFF by default so every stored prompt
# compiles byte-identically until a measurement moves a default. Qamba's own
# wording throughout (R1: the Maestro originals stay out of this shared file).
#   speech_guard  "A" (today: a listener clause per line + _ONLY_THE_LINES),
#                 "B" (no listener clause; lines spoken once, in order),
#                 "C" (B, plus the speaker closing their lips after each line —
#                 the vendor example's follow-through),
#                 "E" (B, plus silence with lips closed after the last line).
#   quote_lines   False: a recording's definition names speaker, (Sx) and shot
#                 but never the words, which then appear once, inside <d>.
#   identity      True: a reference says what it is FOR, affirmatively — a
#                 person's sheet supplies identity and appearance, a prop sheet
#                 the object's design — plus a principal count (people only)
#                 and one appearance-only sentence for every reference.
#   voice_room    False: a timbre voice reference is NOT told to sit in the
#                 scene's room (A10's sentence, compiled whenever the arm is
#                 unset); True states it. The pod A/B lever of research/
#                 maestro2/audio-voice.md item #14 — unmeasured either way.
#   plain_defs    True: a person's definition reads the vendor's way — "<Subject 1>
#                 is Mira, shown in <Picture 2>, with this appearance — early
#                 thirties, …" — with no colon and no "speaking in the target
#                 video" before the identity line. H3 has been heard SAYING the
#                 opening of an identity line ("early thirties"), and the
#                 colon form reads like a speaker label (the dialogue A/B).
#   silently      True: the word "silently" in every non-speaking action — a
#                 shot with no line gets it on its action, a listener "listens
#                 silently" rather than "without speaking" (rocky533's H3 tip
#                 against mumbling, 2026-09; the dialogue A/B's lever).
#   base_envelope True: an fl2va block (t2v / i2v / flf) compiles to that
#                 checkpoint's own format — the vendor's alignment line where
#                 frames are supplied, then the three core fields, with what
#                 the six-section form put in its definitions folded into the
#                 opening of [Shot 1] (director-prompting.md A4). Today every
#                 mode compiles the reference-mode envelope, which the fl2va
#                 checkpoint was not trained to read. r2v is untouched.
_LINES_ONCE = "Each tagged line is spoken once, in the order it is listed."
_LINES_ONCE_THEN_QUIET = (_LINES_ONCE + " After the last line, everyone stays "
                          "silent with lips closed.")
_APPEARANCE_ONLY = ("Every reference picture of a person or an object supplies "
                    "appearance only; each shot's setting, composition, pose, "
                    "camera view and motion come from its own description.")

# The base envelope's fixed sentences (arm `base_envelope`, A4). The I2VA line
# is the vendor's own instruction, word for word from its base-modes guide
# (director/knowledge/h3_official_base_modes.md §2.1), which the fl2va
# checkpoint expects as the first line of the prompt; the FL2VA one is
# `flf_alignment_line`. The rest is ours.
I2V_ALIGNMENT = ("For the target video, at 0.00 seconds into the target video, "
                 "<Picture 1> (from [Shot 1]) is fully referenced.")
_I2V_OPENS = ("It opens exactly on <Picture 1>: the people in it, their clothing and "
              "where they stand, the setting and the light all carry over, and the "
              "action develops forward from that frame.")
_FLF_OPENS = ("It opens exactly on Picture 1 and travels continuously to Picture 2, "
              "which it reaches in its final frame.")
_FLF_CLOSING = ("The final shot arrives at Picture 2's framing, poses and positions "
                "exactly in its last frame.")


def _names_phrase(names):
    """'A', 'A and B', 'A, B and C'."""
    names = [n for n in names if n]
    if len(names) < 2:
        return "".join(names)
    return ", ".join(names[:-1]) + " and " + names[-1]


def window_beats(beats, t0_ms, t1_ms):
    """The shots a window [t0_ms, t1_ms) of a take overlaps, clipped to it and
    rebased so the window starts at 0 — what a PATCH renders, on its own clock.

    `beats` are compiler beats on the take's clock (content-relative
    `start_ms`, which is the delivered take's own time: the warmup is trimmed
    off). A line is kept only when its estimated span (`native_line_onsets`,
    H3's measured pace) lies wholly inside the window: a patch replaces the
    picture and keeps the take's own sound, so the prompt should ask for the
    mouths that sound holds and no others. Pure."""
    t0, t1 = int(t0_ms), int(t1_ms)
    out = []
    for b in beats or []:
        s = int(b.get("start_ms") or 0)
        e = s + int(b.get("duration_ms") or 0)
        lo, hi = max(s, t0), min(e, t1)
        if hi <= lo:
            continue
        lines = list(b.get("dialogue") or [])
        spans = native_line_onsets(lines)
        keep = [d for d, (a, z) in zip(lines, spans) if t0 <= s + a and s + z <= t1]
        out.append({**b, "start_ms": lo - t0, "duration_ms": hi - lo, "dialogue": keep})
    return out


def _pronouns(identity_line: str):
    """(subject, possessive) for a lips-closed follow-through. Pure; from the
    identity line's own words, and neutral when it names no gender."""
    t = f" {(identity_line or '').lower()} "
    if re.search(r"\b(woman|girl|she|her|lady|mother|sister|daughter|wife|queen)\b", t):
        return "She", "her"
    if re.search(r"\b(man|boy|he|his|gentleman|father|brother|son|husband|king)\b", t):
        return "He", "his"
    return "They", "their"


# A block with no lines gets the speech channel closed too (FMT 24). The
# dialogue twin above (`_ONLY_THE_LINES`) was the only one a block could get, so
# a dialogue-free block said nothing about voices at all — and 8 of Undertow's
# 62 dialogue-free blocks needed their babble gated out (research/maestro2/
# audio-voice.md §1.3). Wordless vocal sounds the ACTION asks for are not
# speech; saying so keeps the guard from silencing a gasp the shot is about.
_NONVERBAL = re.compile(r"(?i)\b(grunt|gasp|scream|laugh|sob|cr(?:y|ies)|sigh|pant|groan|"
                        r"whimper|wail|roar|cough|audible breath)\w*\b")
_NONVERBAL_OK = "Only the wordless vocal sounds the action describes are heard."

# SPEECH-LIKE AMBIENCE BECOMES ROOM TONE (FMT 24; a clause at a time since FMT
# 29, A7). A soundscape that names chatter, murmuring voices or a crowd talking
# is an instruction to generate speech nobody scripted: H3 performs it, and the
# reviewer then flags EXTRA_SPEECH / UNSCRIPTED_SPEECH (Undertow's most
# frequent audio defect). FMT 24 replaced matching WORDS, which caught one of
# Undertow's three real cases and broke the grammar of two ("…nonverbal room
# tone rise below"). Now any CLAUSE (split on , ; "and" and sentence ends) that
# names a human voice source is replaced whole by "nonverbal room tone", once
# per sound field; the clauses around it (sirens, woks, chopsticks) survive.
# Deliberately left out: "whispers" (wind), "calls" (gulls), "laughing" (not
# speech), "dialogue" (a sound field naming it is an acoustic note about the
# scripted lines). "singing" and "talking" count only with a person doing it.
# A SCRIPTED speaker's voice ("Sato's voice echoes…", "their voices echo…",
# "character voices sound natural") is acoustics of real lines and is kept.
# Negations backfire at cfg 1.0: a "No …" sentence or clause is dropped,
# keeping a contrast tail ("No music, only rain" -> "rain").
_HUMAN = (r"(?:crowds?|people|vendors|customers|patrons|guests|passengers|onlookers|audience|"
          r"diners|shoppers|workers|students|children|kids|neighbou?rs|tourists|men|women|"
          r"someone|somebody|a\s+(?:man|woman|child|girl|boy|voice))")
_VOICE_SOURCE = re.compile(
    r"(?i:\b(?:voices?|chatter(?:ing|s)?|babbl(?:e|es|ing)|conversations?|shouting|shouts|"
    r"yelling|calling\s+out|announcements?|announcer|public\s+address|paging(?!\s+through)|"
    r"speech|vocali[sz]ations?|"
    rf"{_HUMAN}\s+(?:\w+\s+)?(?:talking|singing|humming|speaking|arguing|murmur\w*)|"
    rf"{_HUMAN}(?:'s)?\s+(?:\w+\s+){{0,2}}murmur\w*|"
    rf"murmur\w*\s+of\s+(?:voices|conversations?|the\s+crowd|{_HUMAN})|"
    rf"murmuring\s+(?:voices|{_HUMAN})|"
    r"(?:distant|background|indistinct|muffled|faint|overlapping|nearby)\s+talking)\b)"
    r"|(?<![A-Za-z])P\.A\.(?![A-Za-z])|\bPA\b")
_SCRIPTED_VOICE = re.compile(
    r"\b(?:(?i:their|his|her|its|the\s+characters?'?|characters?'?)\s+|[A-Z][\w-]*'s\s+)(?i:voices?|speech)\b")
_CLAUSE_SEP = re.compile(r"(;\s*|,\s*|\s+and\s+|(?<=[.!?])\s+)")
_NO_START = re.compile(r"(?i)^\s*no\s")
_CONTRAST_TAIL = re.compile(r"(?i)(?:[,;:]\s*|\s+)(?:only|just|but|except(?:\s+for)?)\s+(.+)$")
_WITHOUT_VOICES = re.compile(
    r"(?i),?\s+without\s+(?:any\s+)?(?:voices?|chatter|talking|speech|dialogue|words)\b")
_ONLY_ROOM_TONE = re.compile(r"(?i)^[\s.;,:!?]*(?:nonverbal\s+room\s+tone[\s.;,:!?]*)*$")
_WATER_MURMUR = re.compile(r"(?i)\b(rain|water|wind|sea|river|stream)\s+murmur(?:s|ing)?\b")
_WATER_VERB = {"rain": "patters", "water": "laps", "wind": "rustles", "sea": "washes",
               "river": "runs", "stream": "runs"}


def _contrast_tails(text):
    """"No music, only rain" -> "rain". A "No …" sentence with no contrast
    tail is left for the clause pass, which drops just its "no …" clause."""
    out = []
    for sent in re.split(r"(?<=[.!?])\s+", text):
        tail = _CONTRAST_TAIL.search(sent) if _NO_START.match(sent) else None
        out.append(tail.group(1) if tail else sent)
    return " ".join(out)


def _scrub_clauses(text):
    """Voice clauses become one "nonverbal room tone"; "no …" clauses go."""
    parts = _CLAUSE_SEP.split(text)
    clauses, seps = parts[0::2], parts[1::2]
    out, replaced = [], False
    for i, clause in enumerate(clauses):
        end = re.search(r"[.!?]+\s*$", clause)
        tail = end.group(0).strip() if end else ""
        negation = bool(_NO_START.match(clause))
        voice = (not negation and _VOICE_SOURCE.search(clause)
                 and not _SCRIPTED_VOICE.search(clause))
        if negation or (voice and replaced):
            # a dropped clause takes its separator with it; its sentence end stays
            if tail and out and not re.search(r"[.!?]$", out[-1][1]):
                out[-1][1] += tail
            continue
        if voice:
            replaced = True
            clause = ("Nonverbal room tone" if clause.lstrip()[:1].isupper()
                      else "nonverbal room tone") + tail
        out.append([seps[i - 1] if (i and out) else "", clause])
    return "".join(sep + clause for sep, clause in out).strip()


def sanitize_sound(text):
    """Sound prose with no voice source left in it for H3 to perform. Pure;
    None stays None. What is left may be empty, or only "nonverbal room
    tone": `only_room_tone` says so and the compilers name the place instead."""
    if not text:
        return text
    out = _WITHOUT_VOICES.sub("", str(text))
    out = _scrub_clauses(_contrast_tails(out))
    out = _WATER_MURMUR.sub(lambda m: f"{m.group(1)} {_WATER_VERB[m.group(1).lower()]}", out)
    return out


def only_room_tone(text):
    """True when a scrubbed sound field says nothing but room tone (or nothing)."""
    return bool(_ONLY_ROOM_TONE.match(text or ""))


def with_audio_defaults(text: str, *, allow_speech: bool = False) -> str:
    """Close H3's two AUDIO channels on a prompt nobody compiled.

    H3's format is three fields and two of them are sound. `compile_block`
    writes all three; the free-standing clip path sends `payload.prompt`
    VERBATIM (invariant #6's one documented exception), so an extend or a
    chain reaches the model with no `overall_soundscape` and no
    `non_diegetic_music` at all — and H3 fills both itself. Measured on two
    renders of a silent fight: speech-band energy at -20.3 and -21.4 dB
    against the source block's -25.3, i.e. the model inventing an audio bed,
    which is where "a background voice-over from nowhere" comes from.
    `non_diegetic_music` is literally the channel for it — the guide's words
    are "background music that the characters cannot hear and only the
    audience can hear".

    Two things this deliberately does NOT do:

      * It never writes `overall_soundscape`. `N/A` there means complete
        silence and the guide says to use it only when silence was asked for;
        anything else would be this module inventing sound design, which is
        the writer's job. Ambience is not the complaint — invented speech is.
      * It never touches a prompt that already carries dialogue. A prompt with
        `says:` or `<d>` wants speech, and closing the channel under it would
        silently drop the line the user wrote.

    Idempotent, so an enhance that already produced a full envelope passes
    through untouched.
    """
    text = text or ""
    if not text.strip():
        return text
    low = text.lower()
    wants_speech = allow_speech or any(m in low for m in _SPEECH_MARKERS)

    # ORDER MATTERS. On BARE PROSE the whole string is the description, so the
    # clause has to be placed while that is still true — append the music field
    # first and `_append_to_description` finds no label, puts the clause at the
    # end of everything, and lands it INSIDE the music value. Which is the
    # exact failure its own docstring warns about, one line up.
    out = text
    if not wants_speech and _NO_SPEECH.lower() not in low:
        out = _append_to_description(out, _NO_SPEECH)
    if "non_diegetic_music:" not in low:
        out = out.rstrip() + f"\n\nnon_diegetic_music: {_NA}"
    return out


def _append_to_description(text: str, clause: str) -> str:
    """Put a terminal clause at the END of the description field.

    The mirror of `with_triggers`, which opens it: same reason for the same
    care. Stapled to the end of an ENVELOPE the clause lands after
    `non_diegetic_music:`, outside every field H3 reads — present in the
    string and absent from the prompt. So it goes at the end of the
    description's own text when there is a label, and at the end of the whole
    thing when there is not.
    """
    for label in _DESC_LABELS:
        i = text.find(label)
        if i == -1:
            continue
        # The description runs until the next field label, or to the end.
        rest = text[i + len(label):]
        ends = [rest.find(f"\n{k}") for k in
                ("overall_soundscape:", "non_diegetic_music:", "subject_definitions:",
                 "retention_analysis:")]
        cut = min([e for e in ends if e != -1], default=-1)
        if cut == -1:
            head, tail = text, ""
        else:
            j = i + len(label) + cut
            head, tail = text[:j], text[j:]
        return head.rstrip() + " " + clause + tail
    return text.rstrip() + " " + clause


def _staged_others(beat, subj_no):
    """This beat's cast, intersected with the subjects the envelope declares.

    Note `subj_no` means DECLARED, not "holds a picture" — a cast member with
    no reference slot still gets a `<Subject N>` and an identity line. That is
    fine, and the intersection is still the right filter: both halves are
    people the prompt has already put in this shot, so the guard can only ever
    constrain someone, never introduce them. An undeclared name appearing in a
    guard sentence would be the invented-extra artifact, since a guard is
    prose and prose is what H3 draws extra people out of."""
    return [nm for nm in (beat.get("cast_names") or []) if nm in subj_no]


_COUNT_WORDS = ("zero", "one", "two", "three", "four", "five", "six",
                "seven", "eight", "nine")


def _count_word(n) -> str:
    """Small counts as words ("four-panel"), anything else as digits.

    The vendor's own storyboard examples spell the panel count ("six-panel"),
    and a digit next to the panel NUMBERS the sheet is asked to print reads as
    one of them."""
    n = int(n)
    return _COUNT_WORDS[n] if 0 <= n < len(_COUNT_WORDS) else str(n)


def _shots_list(idxs) -> str:
    return ", ".join(f"[Shot {i}]" for i in idxs)


# Words that make the noun after them a DIFFERENT individual ("a second
# trooper", "another guard"): never the defined subject's own first mention.
_OTHER_ONE = re.compile(r"(?i)\b(?:second|third|another|other|more|two|three|four|"
                        r"several|many|few|dozen|dozens)\s+$")


def is_class_name(name) -> bool:
    """A cast entry filed under a single common noun — "Trooper", "Guard".

    The prose never writes such a name as a name: it writes "a trooper", "the
    trooper's weight", "troopers pour up". One word, letters only; whether the
    prose really uses it as a noun is asked of the text (`class_plural`)."""
    return bool(re.fullmatch(r"[A-Za-z]{4,}", str(name or "").strip()))


def class_plural(name, text) -> bool:
    """Does `text` speak of MORE THAN ONE of this class ("troopers", "a second
    trooper")? Then the bible entry is a design shared by a group, and both the
    subject's definition and the cast close have to say so."""
    if not is_class_name(name):
        return False
    n = re.escape(str(name).strip())
    return bool(re.search(rf"(?i)\b{n}s\b", text or "")
                or re.search(rf"(?i)\b(?:second|third|another|other|two|three|four|"
                             rf"several|many|more)\s+{n}\b", text or ""))


def bind_forms(present, others=()):
    """[(spelling, owner)] — every spelling shot prose may use for a present
    character, longest first. Pure.

    The FULL name always binds. A shorter form (`storyplan.name_forms`: the
    name before a variant's " — ", and each capitalised part that is not a
    title) binds only when nobody else in the bible answers to it — "a fragment
    two people share belongs to neither", the rule `storyplan._split_forms`
    already follows. With "Rei" and "Guide Rei" both known, a bare "Rei" is
    Rei and "Guide" alone is Guide Rei."""
    names = [c["name"] for c in present]
    everyone = list(dict.fromkeys(names + [str(o) for o in (others or ()) if o]))
    forms_of = {n: set(storyplan.name_forms(n)) for n in everyone}
    full_of = {n: {n.strip(), n.split(" — ")[0].strip()} for n in everyone}
    out = set()
    for n in names:
        for f in forms_of[n]:
            if f in full_of[n] or not any(f in forms_of[o] for o in everyone if o != n):
                out.add((f, n))
    return sorted(out, key=lambda x: (-len(x[0]), x[0]))


def named_in(action, present, others=()):
    """Which present characters this shot's ACTION names, by any spelling the
    binder would tag (`bind_forms`, plus a class noun's "a trooper"). Pure."""
    out = set()
    for f, n in bind_forms(present, others):
        if re.search(rf"\b{re.escape(f)}\b", action or ""):
            out.add(n)
    for c in present:
        nm = c["name"]
        if nm not in out and is_class_name(nm) and re.search(
                rf"(?i)\b{re.escape(nm)}\b", action or ""):
            out.add(nm)
    return out


def position_place(p) -> str:
    """`at X, facing Y, <doing>` -> `at X, facing Y`. Pure.

    A position is `storyplan.position_text`: where, facing, then what the
    person is DOING — and the blocking state carries `doing` forward until the
    Continuity Director changes it. Measured on one anime episode scene
    1 (2026-12-16): Aiko's start state was written as "crouched low, cutting
    under its arm", so the wide where the action says she "stands on the top
    step" also said she was crouched and cutting, and five later shots (an
    over-the-shoulder, a rope-crack, a stand-off) repeated the cut under an
    arm that had ended three shots earlier. Where the shot's own action names
    a person, the action is the authority on what they do; the position keeps
    what the action does not say — where they are and which way they face.
    With no `facing` clause the place cannot be told from the doing, and the
    text is returned whole."""
    parts = [x.strip() for x in str(p or "").split(",")]
    for i, x in enumerate(parts):
        if x.lower().startswith("facing "):
            return ", ".join(parts[:i + 1])
    return str(p or "")


def _bind_subject_names(action, present, subj_no, shot_no, *, tagged=True, others=()):
    """One shot's action prose, with each present character's name replaced by
    the label the envelope defined them under.

    THREE RULES: LONGEST NAME FIRST, ON WORD BOUNDARIES, ONE PASS.
    They are `image_prompt._h3_panel`'s rules arriving on the video side, and
    each was a bug here first. The panel compiler learned them from a location
    called "Alternate City - Astronaut Rei Flashback"; this one learned them
    from a cast of "Rei", "Guide Rei", "Knight Rei" and "Astronaut Rei".

    WHAT THE PLAIN `action.replace(name, rep, 1)` DID TO THAT CAST, measured on
    Rei EP04 b45 and reproducible from its stored prompt: the loop ran in
    `present` order, which is cast order, so "Rei" was substituted first - and
    "Rei" is a substring of "Guide Rei", so the first occurrence her replace
    found was the one INSIDE the guide's name. All three shots came back
    reading `Guide <Subject 1> (Rei - black zip hoodie ...)`. Guide Rei's own
    identity line and her `<Picture 1>` binding never reached the description
    at all, so the render was told the leader is a black-hoodie Rei holding no
    reference picture, and drew exactly that. Nothing errored; the take is a
    perfectly good picture of the wrong character.

    EVERY occurrence of a name is consumed, and only the FIRST carries the
    label. Later mentions stay as the prose wrote them: the tag binds on first
    use (official section 5.3) and the sentence stays readable.

    THE PROSE USES SHORT NAMES, AND FOR THE LIFE OF THIS FUNCTION THEY BOUND TO
    NOTHING (FMT 32). It matched the bible's FULL name only, and the
    cinematographer writes "Ichiro" for "Ichiro Mabuchi" — the same gap
    `image_prompt.featured_cast` closed for staging (74 first-name mentions,
    zero in full, on THE LAST SERVICE). Measured on one anime episode
    b0/b1 (2026-12-16): `<Subject 2> is Ichiro Mabuchi, shown in <Picture 2>`
    was defined and retained, and no shot ever said `<Subject 2>` — the shots
    read "Ichiro grips his walking stick", a name the envelope never tied to
    the picture. `bind_forms` supplies the short spellings, each only where one
    person owns it.

    A CLASS NAME IS A COMMON NOUN IN THE PROSE. The same block defined
    `<Subject 4> is Trooper` and its shots said "a trooper hauls itself",
    "the trooper's weight" — lower case, with an article, which a
    case-sensitive name match can never see. A single-word name that found no
    spelling of its own binds its first "a/the <name>" instead; "a second
    trooper" is someone else and is left alone.

    CASE-SENSITIVE for names, deliberately: widening it would capture a name
    that is also an ordinary word ("Guide", "May", "Will") in lower-case prose
    this compiler has read correctly for its whole life.
    """
    forms = bind_forms(present, others)
    by_name = {c["name"]: c for c in present}
    alts = [re.escape(f) for f, _ in forms]
    owner_of = {f: n for f, n in forms}
    # Class nouns: only for a single-word name no spelling of which is written
    # as a name in this shot.
    class_of = {}
    for c in present:
        nm = c["name"]
        if not is_class_name(nm):
            continue
        if any(re.search(rf"\b{re.escape(f)}\b", action) for f, n in forms if n == nm):
            continue
        if re.search(rf"(?i)\b{re.escape(nm)}\b", action):
            class_of[nm.lower()] = nm
            alts.append(rf"(?i:(?:\b(?:a|an|the)\s+)?{re.escape(nm)})")
    if not alts:
        return action
    pat = re.compile(r"\b(?:" + "|".join(alts) + r")\b")
    labelled = set()

    def _label(nm):
        c = by_name[nm]
        ident = _clause(c.get("identity_line") or "") if shot_no == c["shots"][0] else ""
        if tagged:
            sn = subj_no[nm]
            return (f"<Subject {sn}> ({nm} — {ident})" if ident
                    else f"<Subject {sn}> ({nm})")
        # No tags to hang the identity line on, so it goes inline the way
        # the official FL2VA examples repeat it: Name - attributes - verb.
        return f"{nm} — {ident} —" if ident else nm

    def _once(m):
        txt = m.group(0)
        nm = owner_of.get(txt)
        if nm is None:
            noun = re.sub(r"(?i)^(?:a|an|the)\s+", "", txt).lower()
            nm = class_of.get(noun)
            if nm is None or _OTHER_ONE.search(m.string[:m.start()]):
                return txt
        if nm in labelled:
            return txt
        labelled.add(nm)
        return _label(nm)

    return pat.sub(_once, action)


def nobody_in_frame(beats):
    """True when the plan says outright that no one is on camera: every beat
    carries an explicit, EMPTY `meta.cast` list and no line is spoken on
    screen (an off-screen V.O. line puts no one in frame).

    The cinematographer's `cast` is "ONLY the characters visibly in frame",
    and an empty one is how an insert, a wall of weather or a screen close-up
    says so. It was read as "nothing tagged" instead — the legacy case of rows
    written before `meta.cast` existed — and both the staging and the compile
    fell back to the SCENE's whole cast: Undertow b11, an insert pushing in on
    Mira's personnel photo, staged Sato's and Rui's sheets, declared the video
    "featuring" them, and rendered an invented Sato (v1 drew Rui). A beat with
    no `cast` key at all is still a legacy row and keeps the fallback."""
    if not beats:
        return False
    for b in beats:
        meta = b.get("meta") or {}
        if not isinstance(meta.get("cast"), list) or meta["cast"]:
            return False
        if any((d.get("line") or "").strip() and not d.get("offscreen")
               for d in (b.get("dialogue") or [])):
            return False
    return True


# A6 (Maestro review; OWNER_DECISIONS_v2 item 5): on the NATIVE path — H3
# performs the line itself, no recording staged — say where each line starts
# and ends, in seconds, from its words at H3's pace. The staged-recording path
# has said this since FMT 29 from MEASURED durations; here the numbers are an
# estimate, which is why it is a default-off flag (`params.native_onsets`) for
# a native-voice episode to opt into. The same lead and gap the measured path
# uses (dialogue_synth.SHOT_LEAD_MS / LINE_GAP_MS — pinned by a test).
_ONSET_LEAD_MS = 700
_ONSET_GAP_MS = 500


def native_line_onsets(dialogue, *, lead_ms=_ONSET_LEAD_MS, gap_ms=_ONSET_GAP_MS):
    """[(start_ms, end_ms)] per line of one shot, estimated from its words at
    storyplan.WORDS_PER_SEC, on the shot's own clock. Pure."""
    out, t = [], lead_ms
    for d in dialogue or []:
        w = storyplan.words((d or {}).get("line"))
        dur = int(w / storyplan.WORDS_PER_SEC * 1000) if w else 0
        out.append((t, t + dur))
        t += dur + gap_ms
    return out


def compile_block(
    *,
    render_ms: int,
    warmup_ms: int,
    aspect: str,
    style: str,
    medium: str,
    beats: list,
    cast: list,
    environment: dict | None,
    ref_slots: list,
    mode: str = "r2v",
    native_onsets: bool = False,
    has_end_frame: bool = False,
    audio_mode: str = "native",
    lip_sync: bool = True,
    lyrics: list | None = None,
    locked_kind: str = "music",
    next_opening: str | None = None,
    prev_closing: str | None = None,
    cuts_from_prev: bool = False,
    soundscape_hint: str | None = None,
    music_hint: str | None = None,
    audio_refs: list | None = None,
    video_refs: list | None = None,
    scene_time: str | None = None,
    vfx_language: str | None = None,
    scene_type: str | None = None,
    props: list | None = None,
    lora_triggers: list | None = None,
    arms: dict | None = None,
    other_names: list | None = None,
    prev_state: str | None = None,
    own_state: str | None = None,
) -> dict:
    """Compile one master pass into the official full-reference format.

    beats: ordered [{start_ms (content-relative), duration_ms, action, camera,
      dialogue: [{speaker, line, delivery?, language?}], sfx,
      cast_names: [str]  — who is visibly in frame this beat,
      positions: {name: "at the teller cage"}  — planner-authored spatial
      anchors, stated per shot so independent renders cannot drift people
      across the location}]
    lora_triggers: tokens the block's picked LoRAs need present in the prompt
      (`resolve.lora_triggers`), placed once at the head of the description.
      Almost every H3 adapter needs none; the ones that do were trained with the
      token prepended and the captions stripped of it, so without it here the
      LoRA loads, logs nothing and does nothing. It goes INSIDE the description
      rather than in front of the compiled envelope for the reason invariant #6
      exists: above `subject_definitions:` is outside every field H3 reads.
    scene_type: the scene's type ("action" arms the equipment discipline
      clause — fights are where models invent weapons).
    props: [{name, look?}] — the story's bible props present in this segment;
      compiled into an equipment line so objects stay the objects designed.
    cast: [{name, identity_line}] — block-level cast; order fixes S1/S2…
    environment: {name, identity_line?|summary?, palette?}
    ref_slots: [{slot (1-based picture number), kind: 'chain'|'start_frame'|
      'character'|'environment'|'scene_ref'|'look', name?, role?, desc?,
      shot_idxs?: [int]}] — mirrors the job's staged reference-image order.

      Three kinds are images of a *scene* rather than a subject, and the
      difference matters more than any other declaration in the prompt:
        chain / start_frame — the target video opens on this exact frame.
          Fully preserved, composition included.
        scene_ref           — a composed storyboard panel for a shot. Its
          framing is intentional, so composition is followed.
        look                — a design/VFX reference. Its rendering is
          followed and its framing explicitly is NOT; copying the staging of
          a look plate overrides the shot we planned.
    lyrics: [{t0_ms, t1_ms, text, singer?}] — RENDER-relative; locked mode only
    locked_kind: what the locked <Audio 1> IS — "music" (the MV master track,
      the historical only case) or "dialogue" (a dialogue spine: the segment's
      recorded conversation placed at true time). Decides the vocal verb
      ("sings" vs "says") and how <Audio 1> is declared; ignored off locked.
    prev_closing: one sentence of what the preceding segment ended on (action
      and/or its final spoken line), stated with the chain declaration so the
      continuation actually continues instead of restarting the moment.
    cuts_from_prev: the block CUTS from its predecessor even though no frame of
      it is staged (blocks.CHAIN_OPEN "fresh"); the closing sentence then says
      the target video cuts to what happens next.
    audio_refs: [{slot (1-based audio number), kind, name, …}] — staged
      reference AUDIO files, numbered independently of pictures (official
      §2.5). Three kinds:
        voice      — a voice-timbre reference for the named cast member: the
                     speaker keeps that timbre, the signal is never copied.
        line       — the named cast member's spoken line, ALREADY PERFORMED
                     (ElevenLabs v3): {text, shot_idx, order}. partially_copy —
                     placed on the timeline verbatim, lips synced to it, all
                     other sound generated around it. Measured (block-5 A/B):
                     100% coverage where the native path failed three times.
        exchange   — ONE recorded conversation (text-to-dialogue) holding
                     every line of the segment in order:
                     {lines: [{speaker, line, shot_idx, order, at_ms}],
                      start: {shot_idx, at_ms}} — at_ms are measured
                     shot-relative placements, start says where the clip
                     itself begins. Same partially_copy contract; each
                     speaker's lips sync to their OWN lines only.
    cast entries may carry `voice` (pitch/timbre/pace prose) — woven in at the
      speaker's first vocal appearance per official §4.4 — and `singer` (bool)
      for locked-audio lip-sync preference.

    mode: the H3 mode this block renders as. <Subject N>/<Picture N> is Ref2VA
      syntax — the FL2VA modes (i2v/flf/t2v) have no reference set to number,
      so emitting those tags there is addressing pictures that were never
      supplied. Non-r2v modes get the same content as plain prose plus the
      FL2VA alignment sentence for whichever frames were handed over.
    """
    if not beats:
        raise CompileError("block has no beats")

    # Numbers are rewritten ONCE, here, so every downstream use — the shot
    # lines, the locked-audio clauses and the summary — says the same thing.
    # Copies, never mutation: `beats` belongs to the caller and the same rows
    # feed the ElevenLabs path, which does not need this.
    beats = [{**b, "dialogue": [{**d, "line": speakable(d.get("line") or "")}
                                for d in (b.get("dialogue") or [])]}
             for b in beats]
    arms = {k: v for k, v in (arms or {}).items() if v is not None}
    guard_arm = str(arms.get("speech_guard") or "A").upper()
    quote_lines = arms.get("quote_lines", True) is not False
    voice_room = arms.get("voice_room", True) is not False
    identity_arm = bool(arms.get("identity"))
    # A/B (OWNER_DECISIONS_v2 item 2c): the shot's spoken lines are written
    # BEFORE its action, so a line hung on an action reads as said during it
    # rather than after it. Off by default.
    speech_first = bool(arms.get("speech_first"))
    silently = bool(arms.get("silently"))
    plain_defs = bool(arms.get("plain_defs"))
    # A4: the fl2va checkpoint's own three-field format for the base modes.
    base_env = bool(arms.get("base_envelope")) and mode in ("t2v", "i2v", "flf")
    # What this block SHOWS, for the state-conditional design language and the
    # palette's alarm colours (FMT 31, storyplan.stated_design/stated_palette).
    _scene_text = " ".join(f"{b.get('action') or ''} {b.get('sfx') or ''} "
                           f"{b.get('camera') or ''}" for b in beats)
    # …and what it shows of a GROUP: the shots plus the place's own background
    # life, which is stated as "present in every shot" (`class_plural`).
    _bg_life = (environment or {}).get("background_life") or ""
    _crowd_text = f"{_scene_text} {_bg_life}"

    def _follow_through(d):
        """Arm C only: the speaker's own lips-closed follow-through after a
        line, instead of a clause about everyone else."""
        if guard_arm != "C":
            return ""
        who_ = (d.get("speaker") or "").split(" — ")[0].strip()
        ident = next((c.get("identity_line") or "" for c in cast
                      if (c.get("name") or "").split(" — ")[0].strip() == who_), "")
        subj_, poss_ = _pronouns(ident)
        return f"{subj_} closes {poss_} lips."

    # ---- who actually appears (beat-level cast, S-ids in cast order) --------
    present: list = []
    for c in cast:
        shots = [i + 1 for i, b in enumerate(beats)
                 if c["name"] in (b.get("cast_names") or [])]
        if shots:
            present.append({**c, "shots": shots})
    # Fallback: nothing tagged (legacy rows) — treat every cast member as
    # present everywhere rather than dropping identity anchors. Not when the
    # plan SAYS nobody is on camera (`nobody_in_frame`).
    if not present and cast and not nobody_in_frame(beats):
        present = [{**c, "shots": list(range(1, len(beats) + 1))} for c in cast]
    locked = audio_mode == "locked"
    # (Sx) IS THE TARGET VIDEO'S SPEAKER ORDER — the first voice heard is S1 —
    # ON EVERY PATH (FMT 24). The vendor's own reference-mode doc says (Sx)
    # "comes from the target video's global speaker order" (director/knowledge/
    # h3_official_ref_mode.md §5.4), and Maestro implements exactly that
    # because "treating Subject 1 as Speaker 1 caused a later character who
    # spoke first to inherit or repeat another character's line" (ref2va.py).
    # Only the locked dialogue spine numbered this way (THE LATE SHIFT b1:
    # Priya spoke first and was S2); every other path used CAST order, and on
    # Undertow EP01 25 of 32 two-speaker blocks came out reversed — those
    # averaged 0.40 dialogue issues per block against 0.14 for the 7 in order
    # (research/maestro2/references-storyboards.md §4.2). Non-speakers keep
    # their sheets and take the remaining ids. A line's speaker string may be a
    # variant spelling of a present subject ("Rei — Coat"), so every spelling
    # a line uses resolves to its subject's one id.
    def _canon(raw):
        raw = (raw or "").strip()
        if not raw:
            return ""
        for c in present:
            if c["name"] == raw:
                return c["name"]
        base = raw.split(" — ")[0].strip()
        for c in present:
            if c["name"].split(" — ")[0].strip() == base:
                return c["name"]
        return raw
    order, seen = [], set()
    for b in beats:
        for d in (b.get("dialogue") or []):
            k = _canon(d.get("speaker"))
            if k and k not in seen:
                seen.add(k)
                order.append(k)
    for c in present:
        if c["name"] not in seen:
            order.append(c["name"])
    speaker_ids = {nm: f"S{i + 1}" for i, nm in enumerate(order)}
    for b in beats:
        for d in (b.get("dialogue") or []):
            raw = str(d.get("speaker") or "").strip()
            k = _canon(raw)
            if raw and k in speaker_ids:
                speaker_ids.setdefault(raw, speaker_ids[k])
                speaker_ids.setdefault(raw.split(" — ")[0].strip(), speaker_ids[k])
    # EVERY voice gets its OWN id, present or not. The map above is built
    # from `present`, so a speaker with no staged body — a phone caller, a
    # fully off-screen V.O. — was absent from it, and the dialogue loop's
    # `sid or 'S1'` fallback then labelled their lines with the FIRST
    # on-screen character's id: two voices, one label, which the model reads
    # as one person speaking both. Fresh ids append after the cast's (the
    # official grammar's own rule for a voice with no defined subject: a
    # stable description plus its own Sx). The locked-dialogue branch already
    # numbers every speaker, so this is a no-op there.
    nxt = len(speaker_ids)
    for b in beats:
        for d in (b.get("dialogue") or []):
            raw = str(d.get("speaker") or "").strip()
            if raw and raw not in speaker_ids \
                    and raw.split(" — ")[0].strip() not in speaker_ids:
                nxt += 1
                speaker_ids[raw] = f"S{nxt}"
    # Who actually SPEAKS in this segment — the multishot pack's measured
    # per-subject asymmetry ("verified blind across a full chain, no
    # cross-speaker bleed"): with several subjects declared, the ones that own
    # lines are declared as speaking and everyone else merely appears, so each
    # voice claim has its own anchor instead of competing for one audio lane.
    # Affirmative on both sides — at cfg 1.0 negations get rendered.
    speaks = {(d.get("speaker") or "").split(" — ")[0].strip()
              for b in beats for d in (b.get("dialogue") or [])}
    speaks.discard("")

    # ---- subject_definitions ------------------------------------------------
    # r2v numbers its inputs (<Picture 1>, <Subject 1>) because Ref2VA is given
    # a set to address. FL2VA is not, so on those modes the same declarations
    # go out as prose and the frames are described by position instead.
    tagged = mode == "r2v"
    # WHO THIS BLOCK MENTIONS WITHOUT A PICTURE (FMT 31). A name in the prose
    # with no sheet staged is an instruction to invent that person: measured
    # on Undertow EP01 v2 b88 (carried context naming Jonah; both seeds drew an
    # unreferenced bearded man) and b122 (a positions line "facing Jonah Okafor"
    # beside only Mira's sheet; the render drew Jonah as a second Mira). The
    # cast this block does not stage, plus any other bible name the caller
    # passes; r2v only — the base modes stage no pictures at all.
    _present_names = {c["name"] for c in present}
    unstaged = ([nm for nm in dict.fromkeys([c.get("name") for c in cast]
                                           + list(other_names or []))
                 if nm and nm not in _present_names] if tagged else [])
    # A3 (research/maestro2/director-prompting.md): hand the seam a STATE.
    seam_arm = bool(arms.get("seam_state"))

    def _subj(n, name):
        """How to name a subject where the tag alone reads fine (summary,
        retention). The body and dialogue want the tag AND the name, so they
        build their own."""
        return f"<Subject {n}>" if tagged else name

    defs = []
    # Which definitions are the frame sentence and which introduce a person —
    # the base envelope (A4) folds the rest into [Shot 1] and says these its own
    # way. Bookkeeping only: nothing here changes what the six sections say.
    frame_def, cast_def = None, {}
    chain = next((r for r in ref_slots
                  if r.get("kind") in ("chain", "start_frame")), None)
    # r2v belongs here as much as i2v does, and its absence was silent. A
    # storyboard scene renders as a run of CHAINED r2v blocks — `chain_from_block_id`
    # is set on every one after the first — but r2v carries no opening frame, so
    # neither branch above fired and the continuation sentence below was compiled
    # for nobody. Measured on AFTERLIGHT's OBSERVATORY: blocks 18 and 19 are
    # chained, `mentions_prev` false in both, and the reviewer's complaint about
    # them was GEOGRAPHY_BREAK — characters restaged from scratch because nothing
    # told the model the segment had a past. Per-shot positions are compiled
    # (the blocking pass writes them); what was missing is that the shot CONTINUES.
    # A chained block that CUTS from its predecessor (blocks.CHAIN_OPEN): the
    # preceding clip's final frame is continuity, not the opening frame. Told
    # to open a new shot on the old shot's exact frame, the model dissolves
    # from one into the other — the double exposure in a block's first second.
    cut_from = None if chain else next(
        (r for r in ref_slots if r.get("kind") == "chain_cut"), None)
    # A cut that stages no frame of the predecessor (blocks CHAIN_OPEN "fresh")
    # is still a cut: the closing sentence below must not say "continues FROM".
    cuts = bool(cut_from) or bool(cuts_from_prev)
    continuing = bool(chain and chain.get("kind") == "chain") or \
        (mode in ("i2v", "r2v") and bool(prev_closing))
    if tagged and chain and chain.get("kind") == "start_frame":
        defs.append(
            f"<Picture {chain['slot']}> is the first frame of [Shot 1]: "
            f"the target video opens on this exact image.")
    elif tagged and chain:
        defs.append(
            f"<Picture {chain['slot']}> is the first frame of [Shot 1], "
            f"the exact final frame of the preceding clip of this video.")
    elif tagged and cut_from:
        defs.append(
            f"<Picture {cut_from['slot']}> is the final frame of the preceding clip of "
            f"this video, and the target video cuts from it to [Shot 1]. Take from it "
            f"the space, the lighting and what each person is wearing; [Shot 1] is "
            f"framed as it states.")
    elif mode == "i2v":
        frame_def = len(defs)
        defs.append("The supplied image is the first frame of [Shot 1]: the target video "
                    "opens on this exact image and continues from it.")
    # A reference VIDEO is the vendor's own continuation channel (ref mode:
    # cite <Video N> "where its source state, structure, or continuation
    # relationship applies"), and ref2va takes three of them. Videos number
    # independently of pictures and audios, exactly as §2.5 says of audio.
    # Phrased entirely in the positive: "begins after its final frame" rather
    # than "does not replay it" — a prohibition is the shape that produced two
    # signs when one was asked for.
    for v in (video_refs or []):
        defs.append(
            f"<Video {v['slot']}> is the preceding clip of this same video, "
            f"ending on the exact moment the target video continues from. Take from "
            f"it the geography of the space, where each subject stands and which "
            f"way they face, and the lighting; the target video begins after its "
            f"final frame and carries that arrangement forward.")
    if continuing and prev_closing and unstaged:
        # The carried context names people the block does not stage: drop
        # those clauses, and keep the line-already-spoken guard without the
        # name of a speaker who is not here.
        head, sep, tail = prev_closing.partition(" — with ")
        spk = tail.split("'s final line")[0] if sep else ""
        head = storyplan.unnamed(head, unstaged, keep=_present_names)
        if sep and spk and any(spk == f or spk in storyplan.name_forms(f)
                               for f in unstaged):
            tail = "the final line" + tail.split("'s final line", 1)[1]
        prev_closing = (f"{head} — with {tail}" if head and sep else head) or None
    if seam_arm and continuing and prev_state:
        st = storyplan.unnamed(storyplan.seam_state(prev_state), unstaged, keep=_present_names)
        if st:
            defs.append((f"The preceding shot ended with this arrangement: {_clause(st)}; "
                         f"[Shot 1] cuts in on it from its own angle."
                         if cuts else
                         f"The target video opens on the arrangement the preceding "
                         f"shot ended with: {_clause(st)}."))
    if continuing and prev_closing and not (seam_arm and prev_state):
        defs.append(f"The preceding clip ended as {_clause(prev_closing)}; "
                    + ("the target video cuts to what happens next — the "
                       if cuts else
                       "the target video continues FROM that completed moment — the ")
                    + "actions already performed there are finished and are not "
                    "repeated or re-enacted.")
        # The dialogue twin of the line above. Without it a continuation
        # re-performs its predecessor's closing line (in whichever mouth is
        # handy) and its own lines get squeezed past the cut — measured live
        # as the block 8→9 echo cascade.
        if audio_mode != "locked":
            first_dlg = next(((i + 1, b["dialogue"][0]) for i, b in enumerate(beats)
                              if b.get("dialogue")), None)
            if first_dlg:
                k, d0 = first_dlg
                who0 = (d0.get("speaker") or "the first speaker").split(" — ")[0].strip()
                defs.append(f"No words spoken in the preceding clip are spoken "
                            f"again in this one; the first dialogue in the target video "
                            f"is {who0}'s line in [Shot {k}].")
            # A block with NO lines says nothing about earlier dialogue (A16,
            # research/maestro2/director-prompting.md): the sentence that did
            # ("no dialogue from before carries over") is a mention of speech in
            # a clip that should have none, and silent successors of talking
            # blocks babbled 7 of 18 times against 2 of 28. `_NO_SPEECH` closes
            # the channel on those blocks instead.
    elif mode == "flf":
        frame_def = len(defs)
        defs.append("The first supplied image is the first frame of [Shot 1] and the second is "
                    "the final frame of the target video: the target video opens on the first exactly "
                    "and arrives at the second exactly.")
    subj_no = {}
    n = 0
    for c in present:
        n += 1
        subj_no[c["name"]] = n
        pics = [r for r in ref_slots
                if r.get("kind") == "character" and r.get("name") == c["name"]]
        src = " and ".join(f"<Picture {p['slot']}>" for p in pics)
        src_txt = f", shown in {src}" if src and tagged else ""
        lead = f"<Subject {n}> is {c['name']}" if tagged else c["name"]
        # The speak/appear clause only exists when there is an asymmetry to
        # state: a lone subject, or a segment where everyone or no one talks,
        # keeps the historical byte-identical line.
        speak_txt = ""
        if len(present) > 1 and speaks and any(p["name"] in speaks for p in present) \
                and not all(p["name"] in speaks for p in present):
            speak_txt = (", speaking in the target video" if c["name"] in speaks
                         else ", who appears in the target video")
        cast_def[c["name"]] = len(defs)
        if plain_defs:
            ident = _sentence(c.get("identity_line") or c["name"])
            words0 = ident.split(" ", 1)[0]
            if (ident[:1].isupper() and ident[1:2].islower()
                    and words0.rstrip(",.") not in c["name"].split()):
                ident = ident[0].lower() + ident[1:]
            defs.append(f"{lead}{src_txt}, with this appearance \u2014 {ident}")
        elif identity_arm and src and tagged:
            verb = "supply" if len(pics) > 1 else "supplies"
            defs.append(f"{lead} from {src}{speak_txt}: "
                        f"{_sentence(c.get('identity_line') or c['name'])} "
                        f"{src} {verb} this person's identity and appearance; the "
                        f"shots below set where they are and what they do.")
        else:
            defs.append(f"{lead}{src_txt}{speak_txt}: "
                        f"{_sentence(c.get('identity_line') or c['name'])}")
        if class_plural(c["name"], _crowd_text):
            # ONE DESIGN, SEVERAL BODIES. "Trooper" is filed as a character and
            # the shots say "troopers pour up" and "a second trooper": the
            # sheet is the design of every one of them, and left unsaid the
            # envelope defines one trooper and then closes the cast around it.
            defs[-1] += (f" Every {c['name'].lower()} in the target video has "
                         f"this same design.")
    env_subj = None
    # Initialised OUT here because the terminal no-grid close reads it and runs
    # for every block, environment or not — born inside the branch below it is
    # a NameError on the commonest path there is.
    env_sheet = None
    env_pic = next((r for r in ref_slots if r.get("kind") == "environment"), None)
    if environment is not None:
        n += 1
        env_subj = n
        env_line = _clause(environment.get("identity_line")
                           or environment.get("summary") or environment.get("name", ""))
        env_sheet = env_pic if (env_pic or {}).get("role") == "coverage" else None
        src_txt = (f", shown across <Picture {env_pic['slot']}>"
                   if env_sheet else f", shown in <Picture {env_pic['slot']}>") \
            if env_pic and tagged else ""
        _pal = storyplan.stated_palette(environment.get("palette"), _scene_text)
        pal = f"; its palette of {_pal} is retained" if _pal else ""
        # The writer's background_life is what keeps a location from playing
        # as an empty backdrop: it rides the environment's definition so every
        # shot inherits the same inhabitation.
        bg = _clause(environment.get("background_life") or "")
        bg_txt = f" Background life of the space, present in every shot: {bg}." if bg else ""
        lead = (f"<Subject {n}> is the {environment.get('name', 'environment')} environment"
                if tagged else f"The {environment.get('name', 'environment')} environment")
        defs.append(f"{lead}{src_txt}: {env_line}{pal}.{bg_txt}")
        # THE ENVIRONMENT'S PICTURE CAN BE A CONTACT SHEET, and then it is a
        # picture OF A GRID — which H3 obeys over a sentence, exactly as it
        # does with a segment storyboard. Left undeclared, the one slot that
        # says what the place looks like tells the model to render panels.
        #
        # So the same grammar the `block_sheet` definition uses is applied
        # here, with the one difference that matters: a storyboard's panels are
        # a SHOT ORDER and these are VANTAGES ON ONE SPACE, simultaneous rather
        # than sequential. Saying "read each panel as a shot beat" about a
        # coverage sheet would turn a location reference into an eight-cut
        # edit nobody planned.
        if env_sheet and tagged:
            k = int(env_sheet.get("views") or 0)
            count = f"{_count_word(k)}-view " if k else ""
            order = (" read left-to-right then top-to-bottom,"
                     if env_sheet.get("columns") else "")
            # A coverage sheet is drawn once, in one light, and a scene has
            # its own: this project's stair sheet is overcast DAYLIGHT and the
            # scene is "Night, heavy rain". "Take its … light" beside "takes
            # place at night" is two instructions about one thing.
            take = ("architecture, materials, fixtures and dressing from every "
                    "panel together — the time of day, the weather and the "
                    "light are the ones this description states —"
                    if scene_time else
                    "architecture, materials, fixtures, dressing, palette and "
                    "light from every panel together,")
            defs.append(
                f"<Picture {env_sheet['slot']}> is the complete {count}coverage "
                f"sheet for that environment,{order} each panel the same single "
                f"place photographed from a different camera placement. Take "
                f"its {take} and treat the panels as "
                f"views of ONE continuous space rather than as separate "
                f"locations or as one composite image. They are not a shot "
                f"order and not a sequence of cuts.")
    for r in ref_slots:
        if r.get("kind") not in ("scene_ref", "look", "block_sheet"):
            continue
        target = _shots_list(r.get("shot_idxs") or [1])
        desc = _clause(r.get("desc") or r.get("name") or "the intended look")
        if r.get("kind") == "block_sheet":
            # THE ONE PICTURE THAT IS THE WHOLE SEGMENT'S SHOT PLAN (FMT 32).
            #
            # The sentence is the vendor's own (h3_official_ref_mode.md §2.2:
            # "<Picture 3> is a storyboard reference for [Shot 1] and [Shot 2],
            # defining their viewpoint, subject placement, and shot order") —
            # one picture mapped to several shots is the documented use — plus
            # the one thing every measured success adds: the panel→shot MAP.
            # "H3 reads the whole grid as one reference image, so the text has
            # to set the order" (ai-muninn, 13-14 of 16 panels followed with a
            # per-panel map against 2-3 with one sentence).
            #
            # WHAT IT NO LONGER CLAIMS. The FMT ≤31 sentence made the sheet the
            # "character, costume, location and lighting reference" and its
            # retention kept its "palette and rendering style" — written for a
            # sheet drawn in ONE render. Ours is composed from separately drawn
            # panels, and on one anime episode (2026-12-16) the exterior
            # panels came back painterly and half-3D beside cel-anime character
            # sheets: declared the costume and rendering reference, the panels
            # won and the take was not the show's style. Every vendor that
            # documents a storyboard input says the same thing about it — a
            # shot-order and composition plan, with identity and style supplied
            # by separate references (Seedance 2.5, Wan 3, Kling 4).
            k = int(r.get("panels") or len(r.get("shot_idxs") or []) or 1)
            drawn = sorted({int(i) for i in (r.get("shot_idxs") or range(1, k + 1))
                            if 1 <= int(i) <= k}) or list(range(1, k + 1))
            blank = [i for i in range(1, k + 1) if i not in drawn]
            span = (f"[Shot 1] through [Shot {k}]" if k > 2
                    else " and ".join(f"[Shot {i}]" for i in range(1, k + 1)))
            line = (
                f"<Picture {r['slot']}> is the storyboard reference for {span}, "
                f"defining their viewpoint, subject placement, and shot order: one "
                f"sheet of {_count_word(k)} numbered panels, read left-to-right "
                f"then top-to-bottom, panel 1 for [Shot 1]"
                + (f" through panel {k} for [Shot {k}]" if k > 2
                   else f" and panel 2 for [Shot 2]" if k == 2 else "")
                + ". It is a shot plan: each shot of the target video is a "
                  "full-screen shot framed like its own panel.")
            if blank:
                line += (" Panel" + ("s " if len(blank) > 1 else " ")
                         + _names_phrase([str(i) for i in blank])
                         + (" are" if len(blank) > 1 else " is")
                         + " blank: " + _names_phrase([f"[Shot {i}]" for i in blank])
                         + (" are" if len(blank) > 1 else " is")
                         + " framed as its own description states.")
            who = [c for c in present
                   if any(x.get("kind") == "character" and x.get("name") == c["name"]
                          for x in ref_slots)]
            if who and tagged:
                line += (" The look of "
                         + _names_phrase([f"<Subject {subj_no[c['name']]}>" for c in who])
                         + " comes from "
                         + ("their own reference sheets" if len(who) > 1
                            else "their own reference sheet")
                         + ", and the rendering style from this description.")
            defs.append(line)
        elif r.get("kind") == "look":
            # Say the negative explicitly. Without it H3 reads any scene image
            # as something to reproduce, and a VFX plate's framing quietly
            # replaces the shot that was actually planned.
            kindword = "an effect reference" if r.get("role") == "vfx" else "a look reference"
            if identity_arm and r.get("role") == "prop":
                defs.append(f"<Picture {r['slot']}> gives the design of {desc} — its "
                            f"shape, materials and markings. In the target video {desc} "
                            f"is a physical object inside the scene, held or placed as "
                            f"the shots describe and lit by the scene's own light.")
            else:
                defs.append(f"<Picture {r['slot']}> is {kindword} for {target}, "
                            f"defining {desc}. It supplies rendering only — its framing, "
                            f"camera angle and the placement of anything in it are not copied.")
        else:
            # The vendor's sentence, for one panel. It used to end "defining
            # <the shot's action, cut at 160 characters>" — a second, truncated
            # copy of prose the shot states in full ("…Troopers pour up the
            # switchb; its framing is intended"), where the vendor names what a
            # storyboard actually supplies.
            defs.append(f"<Picture {r['slot']}> is a storyboard reference for {target}, "
                        f"defining its viewpoint and subject placement.")
    # Character AND prop sheets are shot on a studio grey — and H3 obeys
    # pictures over prose, so without the disclaimer the backdrop leaks into
    # scenes as a bare grey void behind the cast (live E2 did exactly this,
    # and it recurred "sometimes" with the disclaimer stated only once in
    # defs — it is now also a retention entry naming the exact pictures,
    # because retention is the channel H3 weighs for what to carry over).
    grey_slots = [r["slot"] for r in ref_slots
                  if r.get("kind") == "character" or r.get("role") == "prop"]
    if tagged and grey_slots:
        pics = ", ".join(f"<Picture {s}>" for s in grey_slots)
        env_name = (environment or {}).get("name")
        defs.append(f"The plain grey studio backdrop visible in the reference "
                    f"sheets ({pics}) is a reference-sheet artifact: it never "
                    f"appears in the target video. Every shot takes place inside "
                    f"the declared environment"
                    + (f" — the {env_name}" if env_name else "") + ".")
        # A TURNAROUND IS SIX VIEWS OF ONE PERSON, and nothing said so (FMT
        # 24). Every Undertow block staged one to three of them and two cut to
        # one as a literal insert (b48, b83); the board and coverage sheets had
        # a terminal no-grid close, a turnaround grid did not. Affirmative, per
        # the negation rule above (research/maestro2/references-storyboards.md
        # §4.1); the grid close itself is extended below.
        turns = [r["slot"] for r in ref_slots
                 if r.get("kind") == "character" and r.get("role") == "turnaround"]
        if turns:
            tp = ", ".join(f"<Picture {t}>" for t in turns)
            defs.append(f"{tp} {'each show' if len(turns) > 1 else 'shows'} one person "
                        f"from several angles on one sheet; the target video shows "
                        f"that person once, in the setting, pose and framing each "
                        f"shot describes.")
    if locked:
        defs.append("<Audio 1> is the target video's complete recorded audio track: "
                    "every spoken line of the target video, performed and placed at "
                    "its true time." if locked_kind == "dialogue" else
                    "<Audio 1> is the supplied master music track for the target video.")
    # Voice-timbre references (official §2.4): the speaker keeps the reference
    # audio's timbre; the signal itself is never copied into the target.
    # Line references are the stronger form: the recorded performance itself,
    # placed verbatim (partially_copy) with everything else generated around it.
    voice_refs = []
    line_refs = []
    _ord = {1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth",
            6: "sixth", 7: "seventh", 8: "eighth"}
    # Which line numbers are V.O. cutaways, in the SAME numbering the vocal
    # loop uses (nth dialogue entry across the block's beats). The audio-ref
    # declarations and bindings below are subject-gated — and a fully
    # off-screen speaker is deliberately NOT a subject, so without this set
    # their staged recording would play undeclared and unbound while the
    # native `says:` branch re-performs the words: the FMT-12
    # double-performance, back again from the other end.
    offscreen_orders = set()
    _n = 0
    for b in beats:
        for d in (b.get("dialogue") or []):
            _n += 1
            if d.get("offscreen"):
                offscreen_orders.add(_n)
    if tagged:
        for a in (audio_refs or []):
            if a.get("kind") == "exchange":
                # One clip, many speakers: keep it when anyone in it is
                # present; lines of absent speakers stay unbound (the audio
                # still plays; nobody on screen is told to mouth them) —
                # EXCEPT a line marked offscreen, which binds as V.O.: its
                # speaker is deliberately absent, and leaving it unbound
                # would have the native branch re-perform words the clip
                # already carries.
                xl = [l for l in (a.get("lines") or [])
                      if subj_no.get(l.get("speaker"))
                      or l.get("order") in offscreen_orders]
                if not xl:
                    continue
                line_refs.append(a)
                names = list(dict.fromkeys(l["speaker"] for l in xl))

                def _who_bit(nm):
                    if subj_no.get(nm):
                        return f"<Subject {subj_no[nm]}> ({nm}) ({speaker_ids[nm]})"
                    sid_ = speaker_ids.get(nm)
                    return f"{nm} ({sid_})" if sid_ else str(nm)
                who_list = ", ".join(_who_bit(nm) for nm in names)
                if a.get("track"):
                    # A BLOCK-LENGTH track: the timing is in the audio, so say
                    # when each line is heard — on the segment's own clock —
                    # and that the rest of it is silence.
                    listed = "; ".join(
                        f"at {int(l.get('track_ms') or 0) / 1000:.1f} seconds "
                        f"{l['speaker']} ({speaker_ids.get(l['speaker'], 'S1')}) "
                        f"in [Shot {l.get('shot_idx', 1)}]"
                        + (f": \"{_clause(l.get('line') or '')}\"" if quote_lines else "")
                        for l in xl)
                    defs.append(
                        f"<Audio {a['slot']}> is the target video's recorded dialogue "
                        f"track, exactly as long as the target video itself: every "
                        f"spoken line between {who_list}, in order, heard at "
                        f"exactly its own moment — {listed}. Everywhere else it "
                        f"is silent.")
                    continue
                listed = "; ".join(
                    f"{l['speaker']} ({speaker_ids.get(l['speaker'], 'S1')}) in "
                    f"[Shot {l.get('shot_idx', 1)}]"
                    + (f": \"{_clause(l.get('line') or '')}\"" if quote_lines else "")
                    for l in xl)
                defs.append(
                    f"<Audio {a['slot']}> is the recorded conversation between "
                    f"{who_list} — every spoken line of the target video, in order, "
                    f"exactly as performed: {listed}.")
                continue
            n = subj_no.get(a.get("name") or a.get("speaker"))
            sid = speaker_ids.get(a.get("name") or a.get("speaker"))
            if (a.get("kind") == "line" and not n and sid
                    and a.get("order") in offscreen_orders):
                # A per-line clip for a fully off-screen speaker: no subject
                # to hang it on, and the voice is real — skipping it (the old
                # rule) leaves a staged recording the envelope never declares,
                # and the native branch then re-performs the words over it.
                line_refs.append(a)
                who = a.get("name") or a.get("speaker")
                if quote_lines:
                    defs.append(
                        f"<Audio {a['slot']}> is {who}'s ({sid}) spoken line "
                        f"\"{_clause(a.get('text') or '')}\" — the "
                        f"{_ord.get(a.get('order', 1), 'next')} line of dialogue, "
                        f"heard as an off-screen voice in [Shot {a.get('shot_idx', 1)}].")
                else:
                    defs.append(
                        f"<Audio {a['slot']}> is {who}'s ({sid}) recorded "
                        f"{_ord.get(a.get('order', 1), 'next')} line of dialogue, "
                        f"heard as an off-screen voice in [Shot {a.get('shot_idx', 1)}].")
                continue
            if not n or not sid:
                continue            # not present or never speaks in this block
            who = a.get("name") or a.get("speaker")
            if a.get("kind") == "line":
                line_refs.append(a)
                where = ("heard as an off-screen voice in"
                         if a.get("order") in offscreen_orders else "spoken in")
                if quote_lines:
                    defs.append(
                        f"<Audio {a['slot']}> is <Subject {n}>'s ({who}) ({sid}) "
                        f"spoken line \"{_clause(a.get('text') or '')}\" — the "
                        f"{_ord.get(a.get('order', 1), 'next')} line of dialogue, "
                        f"{where} [Shot {a.get('shot_idx', 1)}].")
                else:
                    defs.append(
                        f"<Audio {a['slot']}> is <Subject {n}>'s ({who}) ({sid}) "
                        f"recorded {_ord.get(a.get('order', 1), 'next')} line of "
                        f"dialogue, {where} [Shot {a.get('shot_idx', 1)}].")
            elif a.get("kind") == "voice":
                voice_refs.append(a)
                # Affirmative ownership, no exclusivity prohibition. The old
                # wording ended "…never to any other speaker", and the
                # multishot pack measured exactly that shape backfiring at
                # cfg 1.0 ("is never blended with <Subject 1>" CAUSED the
                # blending — negations get rendered). Their verified
                # no-cross-speaker-bleed recipe is one plain possessive claim
                # per anchor, which is what this now is.
                defs.append(f"<Audio {a['slot']}> is a recording of "
                            f"<Subject {n}>'s ({who}) ({sid}) speaking voice.")

    # speaker -> the <Audio N> holding their timbre clip (A1 Change 2)
    voice_slot = {(a.get("name") or a.get("speaker")): a["slot"] for a in voice_refs}

    # ---- summary ------------------------------------------------------------
    # Task types from the vendor's own table (h3_official_ref_mode.md §3,
    # director-prompting.md A1 Change 3): a placed recording is `audio reuse`
    # (the same signal, copied in part), a timbre-only voice clip is `audio
    # reference`, the preceding clip staged as <Video N> is `video
    # continuation`. `text to video` is not a vendor type and is no longer
    # written; a block with nothing to tag falls back to reference generation.
    tasks = []
    opens_on_frame = bool(chain) or mode in ("i2v", "flf")
    if opens_on_frame:
        tasks.append("keyframe completion")
    if video_refs and tagged:
        tasks.append("video continuation")
    if tagged and (present or env_pic
                   or any(r.get("kind") in ("scene_ref", "look", "block_sheet")
                          for r in ref_slots)):
        tasks.append("reference generation")
    if locked or line_refs:
        tasks.append("audio reuse")
    if voice_refs:
        tasks.append("audio reference")
    style_word = STYLE_OPENING.get((style or "").lower(), style or "cinematic")
    label = MEDIUM_LABEL.get(medium, "video")
    first_act = _clause(beats[0].get("action"))
    last_act = _clause(beats[-1].get("action"))
    subj_list = ", ".join(_subj(subj_no[c["name"]], c["name"]) for c in present) or "the scene"
    def _lc(t):
        # The borrowed sentence follows "as": its leading article or pronoun
        # is lowercased, and nothing else is — a first word that is not on the
        # list may be a name or a place, and "kanmuri Street" is worse than a
        # capital. (The old test, `t[:2].istitle() is False`, was false for
        # every ordinary sentence, so "ends as The shoulder plate…" shipped.)
        first = t.split(" ", 1)[0] if t else ""
        if first in _LEAD_WORDS and first not in {c["name"] for c in cast}:
            return t[0].lower() + t[1:]
        return t
    # ONE ACTION IS SAID ONCE. With a single shot (or the same action at both
    # ends) "opens as X and ends as X" described the moment twice — on Undertow
    # b8 "…his half-laugh fades as he speaks and ends as …as he speaks", i.e.
    # a summary telling the model the line happens at the start AND the end.
    # Shortened on a sentence or clause break, never mid-word (`brief`).
    if first_act and (len(beats) == 1 or first_act == last_act):
        arc = f"It plays as {_lc(brief(first_act, 160))}."
    else:
        arc = (f"It opens as {_lc(brief(first_act, 160)) if first_act else 'the target video begins'} "
               f"and ends as {_lc(brief(last_act, 160)) if last_act else 'the target video closes'}.")
    summary = (f"[{' + '.join(tasks) if tasks else 'reference generation'}] "
               f"The target video is one continuous part of a {style_word} {label} "
               f"featuring {subj_list}. {arc}")
    if chain:
        summary += " The target video begins from <Picture 1>."
    elif mode == "i2v":
        summary += " The target video begins from the supplied image."
    elif mode == "flf":
        summary += " The target video begins from the first supplied image and ends on the second."
    if locked:
        summary += " <Audio 1> is reused as the complete final audio track."

    # ---- retention_analysis -------------------------------------------------
    ret = []
    if chain:
        origin = ("the supplied opening image" if chain.get("kind") == "start_frame"
                  else "the preceding clip's final frame")
        ret.append(f"<Picture {chain['slot']}> ([Shot 1] first frame): fully_preserved - "
                   f"the target video opens on {origin} exactly, composition and lighting.")
    elif tagged and cut_from:
        ret.append(f"<Picture {cut_from['slot']}> (the preceding clip's final frame): "
                   f"partially_preserved - the space, the lighting and the wardrobe carry "
                   f"over; its framing does not, and [Shot 1] opens on a cut.")
    elif mode in ("i2v", "flf"):
        ret.append("The supplied first frame ([Shot 1] first frame): fully_preserved - the "
                   "target video opens on it exactly, composition and lighting.")
        if mode == "flf" and has_end_frame:
            ret.append("The supplied final frame (last frame of the target video): fully_preserved - "
                       "the target video arrives at it exactly.")
    for c in present:
        ret.append(f"{_subj(subj_no[c['name']], c['name'])} (appears in {_shots_list(c['shots'])}): "
                   f"fully_preserved - {c['name']}'s face, hair, outfit and accessories "
                   f"are retained exactly in every appearance.")
    # The backdrop exclusion restated as retention (same channel that names
    # what IS carried over — one defs sentence alone still leaked grey
    # "sometimes"): the sheets are partially preserved, subject yes, ground no.
    if tagged and grey_slots:
        pics = ", ".join(f"<Picture {s}>" for s in grey_slots)
        ret.append(f"{pics} (reference sheets): partially_preserved - the "
                   f"subjects are taken exactly; the plain grey studio backdrop "
                   f"behind them is a sheet artifact and appears in no shot of "
                   f"the target video.")
    if env_subj is not None:
        who = f"<Subject {env_subj}>" if tagged else (environment or {}).get("name", "The environment")
        ret.append(f"{who} (the environment): fully_preserved - "
                   f"its layout, materials and lighting logic are retained.")
        # Restated in the channel H3 WEIGHS for what carries over — the same
        # belt-and-braces the grey studio backdrop needed, and for the same
        # measured reason: one defs sentence alone still leaked the artifact
        # "sometimes".
        if env_sheet and tagged:
            _light = ("surfaces and materials are taken exactly, lit as this "
                      "description states" if scene_time else
                      "surfaces, materials and light are taken exactly")
            ret.append(f"<Picture {env_sheet['slot']}> (coverage sheet): "
                       f"partially_preserved - the place's own {_light}; its grid "
                       f"layout, panel borders and gutters are a sheet "
                       f"artifact and appear in no shot of the target video.")
    for r in ref_slots:
        if r.get("kind") not in ("scene_ref", "look", "block_sheet"):
            continue
        shots = _shots_list(r.get("shot_idxs") or [1])
        if r.get("kind") == "block_sheet":
            # partially_preserved, like a single panel: the PLAN is kept —
            # order, viewpoint, distance, where each subject sits in frame —
            # and the look is not. It was fully_preserved "palette and
            # rendering style" included, for a sheet drawn in one render; a
            # board composed from separate panels carries whatever each panel
            # drifted to, and retention is the channel H3 weighs hardest.
            ret.append(
                f"<Picture {r['slot']}> (the storyboard): partially_preserved - "
                f"its shot order and each panel's viewpoint, camera height and "
                f"distance, and placement of the subjects in frame are "
                f"followed; its drawing style, colour and the look of each "
                f"person defer to the reference sheets and this description.")
        elif r.get("kind") == "look":
            ret.append(f"<Picture {r['slot']}> ({shots} "
                       f"{'effect' if r.get('role') == 'vfx' else 'look'} reference): "
                       f"partially_preserved - its color, light behavior, material and "
                       f"texture are followed; its framing, camera angle and subject "
                       f"placement are not.")
        else:
            # "the effect's color…" was copy-paste from the look/vfx branch
            # above: a storyboard panel contains no "effect", so the rule named
            # a referent that appears nowhere else in the prompt. Retention is
            # the channel H3 weighs hardest for what to carry over, so the one
            # entry that should have been saying "match this composition" was
            # spending itself on a noun with no antecedent.
            ret.append(f"<Picture {r['slot']}> ({shots} storyboard reference): "
                       f"partially_preserved - its viewpoint, camera distance and "
                       f"the placement of subjects in frame are followed; its "
                       f"drawing style, colour and the look of each person defer "
                       f"to the reference sheets and this description.")
    if locked:
        ret.append("<Audio 1>: fully_copy - <Audio 1> is reused 1:1 as the target "
                   "video's complete final audio track.")
    for a in voice_refs:
        # Affirmative form (the "…is not copied" tail measured as the negation
        # trap at cfg 1.0); "references the voice timbre … speaks with the
        # same voice" is the multishot pack's verified per-voice binding.
        ret.append(f"<Audio {a['slot']}>: reference - the target audio references "
                   f"the voice timbre in <Audio {a['slot']}> so {a['name']} speaks "
                   f"with the same voice.")
    for a in line_refs:
        if a.get("kind") == "exchange" and a.get("track"):
            ret.append(f"<Audio {a['slot']}>: partially_copy - <Audio {a['slot']}> "
                       f"is laid on the target video's timeline from its first "
                       f"frame to its last, so every line plays at exactly its "
                       f"own moment and its silences stay free of speech: it is "
                       f"the target video's complete spoken dialogue, exactly as "
                       f"recorded, and no line of it is re-performed. Ambience, "
                       f"movement and all other sound are generated around it. "
                       f"Each speaker's lips are precisely synced to their own "
                       f"lines within it, and to no one else's.")
            continue
        if a.get("kind") == "exchange":
            start = a.get("start") or {}
            where = (f", beginning about {start['at_ms'] / 1000:.1f} seconds "
                     f"into [Shot {start.get('shot_idx', 1)}]"
                     if start.get("at_ms") is not None else "")
            ret.append(f"<Audio {a['slot']}>: partially_copy - <Audio {a['slot']}> "
                       f"is placed on the target video's timeline verbatim"
                       f"{where}: it is the target video's complete spoken dialogue, "
                       f"exactly as recorded, and no line of it is re-performed. "
                       f"Ambience, movement and all other sound are generated "
                       f"around it. Each speaker's lips are precisely synced to "
                       f"their own lines within it, and to no one else's.")
            continue
        who = a.get("name") or a.get("speaker")
        ret.append(f"<Audio {a['slot']}>: partially_copy - <Audio {a['slot']}> "
                   f"is placed on the target video's timeline verbatim as "
                   f"{who}'s spoken dialogue in [Shot {a.get('shot_idx', 1)}], "
                   f"exactly as recorded; ambience, movement and all other "
                   f"sound are generated around it, and {who}'s lips are "
                   f"precisely synced to it.")

    # ---- detailed_description ----------------------------------------------
    # Official §4.4: a speaker's first vocal event establishes a stable voice
    # identity (pitch, timbre, pace). The writer's voice descriptor is woven in
    # exactly once per block — this is what keeps a character's voice the same
    # across every chained segment.
    voice_of = {c["name"]: _clause(c.get("voice") or "") for c in present}
    announced: set = set()
    # nth-dialogue-line-in-block -> staged line-ref audio slot, so the vocal
    # clause can bind performance to the placed recording instead of asking
    # for a second one.
    line_slot = {}
    line_at = {}
    line_dur = {}
    for a in line_refs:
        if a.get("kind") == "line" and a.get("order"):
            line_slot[a["order"]] = a["slot"]
            if a.get("at_ms") is not None:
                line_at[a["order"]] = a["at_ms"]
            if a.get("dur_ms"):
                line_dur[a["order"]] = a["dur_ms"]
        elif a.get("kind") == "exchange":
            for l in (a.get("lines") or []):
                if l.get("order") and (subj_no.get(l.get("speaker"))
                                       or l["order"] in offscreen_orders):
                    line_slot[l["order"]] = a["slot"]
                    if l.get("at_ms") is not None:
                        line_at[l["order"]] = l["at_ms"]
    dlg_no = 0

    def vocal_who(name):
        sn_ = subj_no.get(name)
        first = name not in announced and bool(voice_of.get(name))
        announced.add(name)
        vtxt = voice_of.get(name, "")
        if sn_ and tagged:
            return (f"<Subject {sn_}> ({name}, {vtxt})" if first
                    else f"<Subject {sn_}> ({name})")
        base = name or "The speaker"
        return f"{base}, with {vtxt}," if first else base

    _pal2 = storyplan.stated_palette((environment or {}).get("palette"), _scene_text)
    pal = f", with a palette of {_pal2}" if _pal2 else ""
    # Time of day is stated once, up front, and holds for the whole segment.
    # It was never compiled before, and H3 defaulted a night platform to
    # overcast daylight — flipping day/night between blocks of one scene.
    when = f" The entire target video takes place at {_clause(scene_time)}; the light never changes to another time of day." \
        if scene_time else ""
    # One design grammar for every impossible effect, stated once up front —
    # without it each block invents its own magic and the same spell renders
    # three different colors across a scene.
    _design = storyplan.stated_design(vfx_language, _scene_text)
    fx = f" Every magical or energy effect in the target video follows one design language: {_clause(_design)}." \
        if _design else ""
    # Equipment discipline: name the designed objects, and in action scenes
    # close the set — H3 conjures shields and second weapons the moment fight
    # prose implies a need for one (measured live: two combatants spawned
    # shields no bible, prompt or storyboard ever mentioned).
    gear = ""
    if props:
        listing = "; ".join(
            p["name"] + (f" ({_clause(p['look'])})" if p.get("look") else "")
            for p in props if p.get("name"))
        if listing:
            gear = f" The story's designed hand props in the target video: {listing}."
    if (scene_type or "").lower() == "action":
        gear += (" No weapon, shield, armor piece or handheld device beyond "
                 "those named in this description appears in any shot — nobody "
                 "produces new equipment mid-action.")
    body = [f"The target video is in a {style_word} {label} style{pal}.{when}{fx}{gear}"]
    # A staged segment storyboard is bound SHOT BY SHOT, not just declared once
    # in the definitions. `<Picture N>` holds every shot of the block, so the
    # only thing that says which panel is which shot is this sentence — without
    # it the sheet is a mood board and H3 picks whichever panel it likes for
    # the opening. Shot 1 gets "opens exactly on", the rest "cuts to", which is
    # the vendor's own storyboard phrasing.
    sheet = next((r for r in ref_slots if r.get("kind") == "block_sheet"), None)
    # Which shots have a DRAWN panel on the sheet. A blank cell keeps the
    # numbering 1:1 with the shots, and a shot told to cut to it would be told
    # to cut to a black frame.
    _sheet_shots = set()
    if sheet:
        _k = int(sheet.get("panels") or len(sheet.get("shot_idxs") or []) or len(beats))
        _sheet_shots = {int(x) for x in (sheet.get("shot_idxs") or range(1, _k + 1))}
    for i, b in enumerate(beats):
        at = "" if i == 0 else f" At {_ts(b['start_ms'] + warmup_ms)}, the shot cuts."
        if sheet and (i + 1) in _sheet_shots:
            # "Framed like", never "opens exactly on": a panel is a plan for
            # the shot, and "opens on panel 1" is the sentence that puts the
            # sheet itself on screen for the first second (TrueNorthAI's
            # measured fix was to state a normal full-screen shot outright).
            at = (f" The target video begins as a full-screen shot framed like "
                  f"panel 1 of <Picture {sheet['slot']}>." if i == 0 else
                  f" At {_ts(b['start_ms'] + warmup_ms)}, the shot cuts to a "
                  f"full-screen shot framed like panel {i + 1} of "
                  f"<Picture {sheet['slot']}>.")
        # Subject labels: first clear appearance carries the identity line,
        # later appearances reuse `<Subject n> (Name)` (official §5.3). The
        # binding itself is `_bind_subject_names` - a cast of overlapping names
        # is the common case here, not a corner one.
        action = _bind_subject_names(_clause(b.get("action")), present, subj_no,
                                     i + 1, tagged=tagged,
                                     others=[c.get("name") for c in cast]
                                     + list(other_names or []))
        cam = _clause(b.get("camera"))
        # `silently` arm: a shot that carries no line says so in its action.
        quiet = (", silently" if silently and action and not any(
            (d or {}).get("line") for d in (b.get("dialogue") or [])) else "")
        line = f"[Shot {i + 1}]{at} {action}{quiet}."
        head_len, act_len = len(f"[Shot {i + 1}]{at}"), len(f" {action}{quiet}.")
        # Spatial anchors, restated per shot: independent segment renders obey
        # the sentence in front of them, not the one two shots back.
        #
        # …but never for a voice on the far end of a phone. The Continuity
        # Director places every name it is given, and given a phone caller it
        # writes a BODY: measured on THE LAST SERVICE b0, `positions` read
        # `"Tam Reed": "at the phone in Mara Vale's hand, facing Mara Vale,
        # seated"`. Stated to H3 beside her staged character sheet, that is an
        # instruction to draw her — and it did, seated in the shop in b0 and
        # standing in the street in b1, in a film where she is only ever a
        # voice on a call. The staging side drops her sheet
        # (`ref_plan_for`); this drops the sentence that would have H3 invent
        # one anyway.
        remote = set(image_prompt.remote_speakers(
            f"{b.get('camera') or ''} {b.get('action') or ''}",
            list((b.get("positions") or {}).keys()),
            [(d or {}).get("speaker") for d in (b.get("dialogue") or [])]))
        # A deliberate V.O. cutaway is the same situation by choice: a line
        # marked `offscreen` means the camera is elsewhere while the voice
        # continues, so a position sentence for its speaker is an instruction
        # to draw them into the shot the DP just cut away from. Only a
        # speaker whose EVERY line here is marked, and whom the shot's own
        # prose does not put in frame (the action outranks the flag).
        remote |= set(image_prompt.offscreen_speakers(
            f"{b.get('camera') or ''} {b.get('action') or ''}",
            b.get("dialogue")))
        pos = {nm: (storyplan.unnamed_position(p, unstaged, keep=_present_names)
                    if unstaged else p)
               for nm, p in (b.get("positions") or {}).items()
               if nm not in remote and nm not in unstaged}
        if pos:
            # A person the action names keeps WHERE and FACING only — what
            # they do is the action's to say (`position_place`).
            acting = named_in(b.get("action") or "", present,
                              [c.get("name") for c in cast] + list(other_names or []))
            pos = {nm: (position_place(p) if nm in acting else p)
                   for nm, p in pos.items()}
            line += (" In this shot " + ", and ".join(
                f"{nm} is {_clause(p)}" for nm, p in pos.items()) + ".")
        line += (f" {cam[0].upper()}{cam[1:]}." if cam else "")
        pre_vocal = len(line)

        if locked:
            line += _locked_audio_clause(
                b, i, present, subj_no, speaker_ids, lyrics, warmup_ms, lip_sync,
                vocal_who=vocal_who,
                verb="says" if locked_kind == "dialogue" else "sings")
        else:
            final_beat = i == len(beats) - 1
            onsets = native_line_onsets(b.get("dialogue")) if native_onsets else []
            for d_k, d in enumerate(b.get("dialogue") or []):
                sid = speaker_ids.get(d.get("speaker"))
                first_voice = d.get("speaker") not in announced   # before vocal_who marks it
                who = vocal_who(d.get("speaker") or "The speaker")
                deliv = _clause(d.get("delivery") or "")
                # "says quietly:" for adverbs, "says in a low whisper:" for phrases
                deliv_txt = (f" in {deliv}" if deliv.split(" ")[0] in ("a", "an", "the")
                             else (f" {deliv}" if deliv else ""))
                lang = d.get("language", "English")
                evt = _event_lead(d)
                # A line in the FINAL shot gets pinned to the front of it:
                # H3 places unanchored lines late, and a late line in the last
                # shot runs into the trim ("Sil. Ope—"). Stated per line, not
                # as a general note — the general note was already there and
                # was not enough.
                when = (", speaking immediately as the shot begins and completing "
                        "the line within the first half of the shot" if final_beat
                        else "")
                if d_k < len(onsets) and onsets[d_k][1] > onsets[d_k][0]:
                    # Shot 1 opens at render t=0 and the trim removes the
                    # warmup, so its clock starts that much later — the rule
                    # ref_slot_offsets follows for a placed line.
                    base = warmup_ms if i == 0 else 0
                    s0, s1 = onsets[d_k]
                    when = (f", beginning about {(s0 + base) / 1000:.1f} seconds into "
                            f"the shot and finishing the complete line by about "
                            f"{(s1 + base) / 1000:.1f} seconds, well before the shot ends")
                dlg_no += 1
                slot = line_slot.get(dlg_no)
                # A line marked `offscreen` is the cinematographer's V.O.
                # cutaway: the voice continues while the camera is on the
                # listener or an insert. The vendor's base-modes guide has
                # exact grammar for it — "says in an off-screen voiceover",
                # followed immediately by a statement that on-screen lips
                # remain closed — and until this branch the compiler could
                # only ever bind a line to an on-camera mouth, so the DP's
                # own "cut to the listener DURING a long line" rule was
                # unexpressible.
                offscreen = bool(d.get("offscreen"))
                if slot:
                    # A staged line ref: the performance already exists, so the
                    # vocal clause BINDS to it (the locked path's grammar) —
                    # stating "says:" beside "placed verbatim" made H3 perform
                    # the line AND place the recording (block 4's rerun spoke
                    # every line twice, measured live). The delivery adverb
                    # stays out: the recording carries the read. A measured
                    # offset says WHERE in the shot the line begins — computed
                    # from the recorded durations, never guessed.
                    at = line_at.get(dlg_no)
                    # A measured placement outranks the final-shot "speak
                    # immediately" nudge: the recording plays where the
                    # placement math put it (tail room already solved), and
                    # stating both gives H3 two contradictory clocks.
                    # …and where it ENDS. The offset alone under-anchors: on
                    # the reference path H3 starts a line late (measured +0.7
                    # to +1.3s past the stated offset on b6) and an unanchored
                    # tail is what runs into the block end — the recording's
                    # own length makes the finish a number instead of a hope.
                    dur = line_dur.get(dlg_no)
                    end_txt = (f" and finishing the complete line by about "
                               f"{(at + dur) / 1000:.1f} seconds, well before "
                               f"the shot ends"
                               if at is not None and dur else "")
                    at_txt = (f", beginning about {at / 1000:.1f} seconds into "
                              f"the shot{end_txt}" if at is not None else "")
                    if offscreen:
                        # No mouth to sync: the recording plays as V.O. The
                        # lips-closed clause replaces the listener guard — it
                        # is the vendor's own required follow-up, and it also
                        # covers the empty-cast insert, where a bare `says:`
                        # would invite H3 to invent the speaker.
                        line += (f" {who} ({sid or 'S1'}){evt} says in an "
                                 f"off-screen voiceover, the voice heard "
                                 f"exactly from <Audio {slot}>{at_txt}"
                                 f"{when if at is None else ''}: "
                                 f"<d>[{lang}] {_spoken(d)}</d>")
                        line += " " + image_prompt.offscreen_vo_clause(
                            _staged_others(b, subj_no))
                    else:
                        line += (f" {who} ({sid or 'S1'}){evt} speaks, precisely "
                                 f"lip-synced to <Audio {slot}>{at_txt}"
                                 f"{when if at is None else ''}: "
                                 f"<d>[{lang}] {_spoken(d)}</d>")
                        # The wrong-speaker guard: with a recording placed on
                        # the timeline, H3 sometimes syncs whichever mouth is
                        # largest in frame. Name the listeners as listeners,
                        # per line.
                        guard = (image_prompt.listener_clause(
                            d.get("speaker"), _staged_others(b, subj_no), silently=silently)
                            if guard_arm == "A" else _follow_through(d))
                        if guard:
                            line += " " + guard
                elif offscreen:
                    # No recording staged (the loud fallback path) — H3
                    # performs the voice itself, still off-screen: the exact
                    # vendor phrase, delivery kept (there is no recording to
                    # carry the read), lips-closed clause required after.
                    line += (f" {who} ({sid or 'S1'}){evt} says in an off-screen "
                             f"voiceover{deliv_txt}{when}: "
                             f"<d>[{lang}] {_spoken(d)}</d>")
                    line += " " + image_prompt.offscreen_vo_clause(
                        _staged_others(b, subj_no))
                elif voice_slot.get(d.get("speaker")) and subj_no.get(d.get("speaker")):
                    # A timbre clip is staged for this speaker: CITE it at the
                    # vocal event, the vendor's own form ("using the clear
                    # youthful voice timbre referenced from <Audio 1>, exclaims
                    # …", h3_official_ref_mode.md; A1 Change 2). The
                    # descriptor moves out of the name's parentheses into it.
                    nm = d.get("speaker")
                    vslot = voice_slot[nm]
                    vdesc = re.sub(r"^(?:a|an|the)\s+", "", _clause(voice_of.get(nm) or ""), flags=re.I)
                    cite = (f"using the {vdesc or 'voice'} referenced from <Audio {vslot}>"
                            if first_voice else
                            f"in the same voice referenced from <Audio {vslot}>")
                    line += (f" <Subject {subj_no[nm]}> ({nm}) ({sid or 'S1'}){evt}, {cite}, "
                             f"says{deliv_txt}{when}: <d>[{lang}] {_spoken(d)}</d>")
                    guard = (image_prompt.listener_clause(
                        d.get("speaker"), _staged_others(b, subj_no), silently=silently)
                        if guard_arm == "A" else _follow_through(d))
                    if guard:
                        line += " " + guard
                else:
                    line += (f" {who} ({sid or 'S1'}){evt} says{deliv_txt}{when}: "
                             f"<d>[{lang}] {_spoken(d)}</d>")
                    # The SAME guard, and its absence here was the gap: this is
                    # the branch H3 performs itself, reached whenever a line
                    # was not staged as audio — the documented loud fallback
                    # when `place_exchange` cannot fit a run, or ElevenLabs is
                    # down. A block with three faces and no recording had
                    # nothing telling H3 whose mouth to move.
                    guard = (image_prompt.listener_clause(
                        d.get("speaker"), _staged_others(b, subj_no), silently=silently)
                        if guard_arm == "A" else _follow_through(d))
                    if guard:
                        line += " " + guard
        if speech_first and not locked and len(line) > pre_vocal:
            # [Shot N] + its lines + its action + positions and camera
            line = (line[:head_len] + line[pre_vocal:] + line[head_len:head_len + act_len]
                    + line[head_len + act_len:pre_vocal])
        body.append(line)
    # THE BLOCK HANDS OFF ITS OWN FINAL STATE, NEVER THE NEXT BLOCK'S ACTION
    # (FMT 24). This used to end "…ending framed exactly on: <the NEXT block's
    # first action> — the next segment opens on this composition", and it cost
    # three ways, all measured on Undertow EP01: it previewed an event the next
    # block then performed again; it drew people this block had no picture of
    # (b29 invented a long-haired woman to satisfy b30's opening, and b30,
    # chained from that frame, kept her); and H3 spoke it — "…the next segment
    # is it" was heard on 4 of 8 clean eval bases. Maestro's rule is the same:
    # a window ends on a STATE and never on the next window's events, and its
    # validator rejects one that "previews later" (research/maestro2/
    # director-prompting.md §6.5). `next_opening` is accepted and ignored.
    # No general timing note after it (FMT 26). "Every spoken line begins early
    # enough in its shot to finish completely, well before the target video
    # ends" was meta about the render rather than the scene, which is the prose
    # H3 is measured voicing (research/maestro2/director-prompting.md A2), and
    # each line now carries its own timing: a staged recording states where it
    # begins and ends in seconds, and a native final-shot line is pinned to the
    # first half of its shot in its own clause.
    closing = "The final shot holds its composition steady through the last frame."
    if seam_arm and own_state:
        st = storyplan.unnamed(storyplan.seam_state(own_state), unstaged, keep=_present_names)
        if st:
            closing = (f"The final shot comes to rest on this arrangement: {_clause(st)}; "
                       f"it holds steady through the last frame.")
    if base_env and mode == "flf":
        # The closing frame IS the last frame: the vendor's FL2VA rule is that
        # the final [Shot N] reaches it, so the final shot lands there rather
        # than holding whatever it arrived at.
        closing = _FLF_CLOSING
    body.append(closing)
    if base_env:
        # THE BASE ENVELOPE HAS NO DEFINITIONS FIELD, so what the definitions
        # carried opens [Shot 1] — the vendor's own order for a keyframe task:
        # style, then the frame's subjects and scene anchors, then the action.
        # The frame sentence gives way to the alignment line plus one anchor
        # sentence, and a person the shots already introduce (their identity
        # inline at first mention, `_bind_subject_names`) is not introduced
        # twice; one no shot names is, so nobody present loses their look.
        instead = {frame_def: _I2V_OPENS if mode == "i2v" else _FLF_OPENS}
        for c in present:
            if c["name"] not in cast_def:
                continue
            first = _clause(beats[c["shots"][0] - 1].get("action"))
            ident = _clause(c.get("identity_line") or "")
            instead[cast_def[c["name"]]] = (
                "" if re.search(rf"\b{re.escape(c['name'])}\b", first)
                else f"{c['name']} — {ident} — is in the scene." if ident
                else f"{c['name']} is in the scene.")
        lead = [body[0]]
        for k, d in enumerate(defs):
            # A definition addressing a reference slot has nothing to address:
            # the fl2va checkpoint is handed frames, never a reference set.
            if re.search(r"<(?:Picture|Audio|Video|Subject) \d+>", d):
                continue
            d = instead.get(k, d)
            if d:
                lead.append(d)
        shot1 = body[1][len("[Shot 1]"):].lstrip()
        body = [f"[Shot 1] {' '.join(lead)} {shot1}".rstrip()] + body[2:]
    description = "\n".join(body)

    # CLOSE THE CAST, when every person this block names has a staged picture.
    #
    # `image_prompt` has done this for PANELS since the invented-extra artifact
    # was measured there, and the block compiler never did — so stills closed
    # their set and the VIDEO, where an extra moves and persists for the whole
    # segment, did not. Measured on THE LAST SERVICE: a two-hander in the watch
    # shop came back with TWO unnamed men standing in the foreground. H3 is the
    # family this file records as obeying terminal negations (the panel's "no
    # split screen, no lettering"), so the sentence works — it was simply
    # absent.
    #
    # Only when NOBODY was dropped, the same rule the panel builders follow: a
    # block whose slot budget evicted a cast member still has that person in
    # the action prose, and claiming a closed set there contradicts it. Remote
    # speakers are excluded from the claim rather than counted as missing —
    # a voice on a phone is not a person the shot failed to stage.
    named = set()
    for b in beats:
        roster = ((b.get("meta") or {}).get("cast") or [])
        remote = set(image_prompt.remote_speakers(
            f"{b.get('camera') or ''} {b.get('action') or ''}", roster,
            [(d or {}).get("speaker") for d in (b.get("dialogue") or [])]))
        # A V.O.-only speaker is a voice, not a person the shot failed to
        # stage — same treatment as a phone caller, or a beat whose roster
        # still carries them (an old storyboard, a hand edit) blocks the
        # close over someone deliberately out of frame.
        remote |= set(image_prompt.offscreen_speakers(
            f"{b.get('camera') or ''} {b.get('action') or ''}",
            b.get("dialogue")))
        named |= {n for n in roster if n not in remote}
    # …AND THE PEOPLE THE PROMPT ITSELF PUTS THERE ARE NOT "OTHER" PEOPLE (FMT
    # 32). The close said "no other person, figure or silhouette" under shots
    # reading "troopers pour up the switchbacks in a loose wave" and "dragging
    # a second trooper down with it", and under an environment whose background
    # life — declared "present in every shot" — is "troopers climb in ones and
    # twos through the fog" (one anime episode b0/b1, 2026-12-16). Two
    # instructions about who is on screen, in one description. The group is
    # named as part of the set instead, so the close still closes it.
    also = []
    for c in present:
        if class_plural(c["name"], _crowd_text):
            who_ = (f"<Subject {subj_no[c['name']]}>" if tagged and not base_env
                    else c["name"])
            also.append(f"the other {c['name'].lower()}s the shots describe, "
                        f"each of {who_}'s design")
    if _bg_life and (re.search(rf"(?i)\b{_HUMAN}\b", _bg_life)
                     or any(class_plural(n, _bg_life) or (
                         is_class_name(n) and re.search(rf"(?i)\b{re.escape(str(n))}\b", _bg_life))
                         for n in [c.get("name") for c in cast] + list(other_names or [])
                         if n and not any(n == c["name"] and class_plural(n, _crowd_text)
                                          for c in present))):
        also.append("the background figures the environment describes")
    plus = (" and " + " and ".join(also)) if also else ""
    if named and named <= set(subj_no) and base_env:
        # The base envelope defines no subjects, so "the defined subjects"
        # would point at nothing: the same close, naming the people.
        who = _names_phrase([c["name"] for c in present if c["name"] in named])
        description += (f"\nThe only people anywhere in the target video are {who}{plus} — "
                        f"no other person, figure, silhouette or passer-by appears "
                        f"in any shot.")
    elif named and named <= set(subj_no):
        description += (f"\nThe only people anywhere in the target video are the "
                        f"defined subjects{plus} — no other person, figure, silhouette "
                        f"or passer-by appears in any shot.")
    if identity_arm and tagged and present:
        # People only: a location or a prop is never counted as a principal.
        who_n = [f"exactly one <Subject {subj_no[c['name']]}>" for c in present]
        tail = ", each distinct," if len(who_n) > 1 else ""
        description += (f"\nPrincipal cast: {' and '.join(who_n)}{tail} in every "
                        f"shot they appear in.")
        if ref_slots:
            description += "\n" + _APPEARANCE_ONLY

    # CLOSE THE SPEECH CHANNEL on a block that speaks — the cast close's audio
    # twin, and terminal for the same reason. A dialogue block's shots are
    # longer than their lines (the lead-in, and on the reference path the
    # late-start room the measured refit adds after each line), and H3 fills a
    # silence it was not told to keep. Measured on Undertow's first scene
    # (2026-09-23, PDD, reference path): five seconds of invented babble ahead
    # of a line placed late in its shot, and a two-line block that opened on
    # babble and then performed BOTH lines twice. The clip path closes the
    # channel on dialogue-free prompts (`with_audio_defaults`); a block that
    # speaks had nothing saying where speech stops. Not on the locked path:
    # there the recording IS the delivered audio and H3 generates no sound.
    if not locked and any((b.get("dialogue") or []) for b in beats):
        description += "\n" + (_ONLY_THE_LINES if guard_arm == "A"
                               else _LINES_ONCE_THEN_QUIET if guard_arm == "E"
                               else _LINES_ONCE)
    elif not locked:
        description += "\n" + _NO_SPEECH
        if any(_NONVERBAL.search(f"{b.get('action') or ''} {b.get('sfx') or ''}")
               for b in beats):
            description += " " + _NONVERBAL_OK

    # DISCLAIM THE SHEET'S OWN FURNITURE, terminally.
    #
    # The one real hazard of staging a contact sheet: it is a picture of a
    # grid, drawn with borders, white gutters and printed panel numbers, and
    # H3 obeys a picture over a sentence. Left unsaid it renders the grid —
    # a video OF a storyboard rather than the storyboard's shots. The
    # reference workflow this grammar comes from says exactly this ("No
    # storyboard grid, panel borders, numbers, split screen") and puts it at
    # the END, which is where this file already records H3 obeying a negation
    # (the panel prompt's "no split screen, no lettering", the cast close
    # above). Terminal and unconditional: it costs one sentence, and the
    # failure it prevents wastes a whole block render.
    # A staged COVERAGE sheet is the same hazard wearing a different hat: one
    # of the block's pictures is a grid, so the close has to fire whether the
    # grid arrived as the segment storyboard or as the location's plate.
    turnaround = any(r.get("kind") == "character" and r.get("role") == "turnaround"
                     for r in ref_slots)
    if sheet or env_sheet or (tagged and turnaround):
        description += (
            "\nThe target video is ordinary full-frame footage. No storyboard "
            "grid, no panel borders, no gutters, no printed panel numbers, no "
            "split screen, no multi-panel layout, no inset, no captions, no "
            "subtitles, no lettering and no watermark appear anywhere in any "
            "frame.")

    # A picked LoRA's trigger opens the description — where the adapters' own
    # authors put it ("begin the output with <token>, "), and checked against
    # the whole description so a writer who already used the word doesn't get
    # it twice.
    if base_env:
        # The base format opens its description ON [Shot 1]; the token goes
        # just inside it, where the vendor's own examples put the style.
        description = ("[Shot 1] " + _trigger_prefix(lora_triggers, description)
                       + description[len("[Shot 1] "):])
    else:
        description = _trigger_prefix(lora_triggers, description) + description

    # ---- soundscape / music -------------------------------------------------
    if locked and locked_kind == "dialogue":
        # A dialogue spine is speech, not score: claiming it as "audience-only
        # music" would tell the model the words are non-diegetic. N/A is the
        # vendor's own no-score token.
        soundscape = ("<Audio 1> provides the complete final audio track: the "
                      "target video's spoken dialogue and the room tone beneath it.")
        music = "N/A"
    elif locked:
        soundscape = ("<Audio 1> provides the complete final audio track; no separate "
                      "ambience or sound effects are added on top.")
        music = "<Audio 1> is directly reused as the complete audience-only music."
    else:
        # One sound field, scrubbed once: "nonverbal room tone" at most once
        # across every beat's sfx, not once per beat. A field that was all
        # voices (or all "No …") names the place's nonverbal ambience instead:
        # "nonverbal room tone" alone is a request for near-silence.
        sfx = [s for s in (b.get("sfx") for b in beats) if s]
        # Each shot's sound is a clause of one field: joined bare, or the
        # field reads "…switchbacks.; Wet claws…".
        raw = soundscape_hint or ("; ".join(dict.fromkeys(
            c for c in (_clause(x) for x in sfx) if c)) if sfx else "")
        heard = sanitize_sound(raw) if raw else ""
        env_name = environment.get("name") if environment else None
        if heard and not only_room_tone(heard):
            # Shortened on a clause break: `[:400]` ended a three-shot block's
            # field on "…down the stairs with a holl." (FMT 32).
            soundscape = _sentence(heard if soundscape_hint else brief(heard, 400))
        elif raw:
            soundscape = _sentence(f"Natural nonverbal ambience of {env_name}"
                                   if env_name else "Quiet natural nonverbal room ambience")
        else:
            soundscape = _sentence(
                f"Natural ambience of {env_name}" if env_name else "Quiet natural room ambience")
        # A TIMBRE CLIP CARRIES ITS OWN ROOM (A10). A voice reference is a TTS
        # clip or a booth recording, and staged beside the scene its acoustic
        # can come with it — a dry studio voice in a flooded cathedral. Said
        # affirmatively and only for timbre refs: a PLACED recording (line,
        # exchange, track) is copied verbatim by design, so there the
        # recording's own room is the target audio and the sentence would
        # contradict `partially_copy`. `voice_room: false` is the A/B arm without it.
        if voice_refs and voice_room:
            slots = " and ".join(f"<Audio {a['slot']}>" for a in voice_refs)
            where = env_name or "this scene"
            soundscape += (f" Each voice from {slots} keeps its timbre and delivery and sits "
                           f"in the space of {where}, at the distance and reflection of the shot.")
        # A bare "N/A" passes through untouched — the vendor's own no-score
        # token: a score baked into one block cannot be episode-consistent, so
        # scoring happens at assembly (the cue sheet / `score_mix`), exactly as
        # on the locked spine. `_sentence` would ship "N/A." — punctuation on
        # a token the model matches literally.
        #
        # NO HINT MEANS NO SCORE. The default used to be "a restrained
        # cinematic score…", and Undertow EP01 measured what that costs: 62 of
        # its 145 blocks (every one without dialogue) compiled with it, H3
        # performed a different cue in each, and the per-block music then sat
        # on the Dialogue lane under the episode's real score. Only an
        # explicit hint (someone asking for a cue on this block) writes music.
        music = (_sentence(music_hint)
                 if music_hint and music_hint.strip().upper() != "N/A" else "N/A")

    if base_env:
        # The fl2va checkpoint's format: the alignment line where frames were
        # handed over (t2v has none), then the three core fields — no
        # definitions, summary or retention, which `full_prompt_text` reads as
        # the base form.
        return {
            "alignment": (I2V_ALIGNMENT if mode == "i2v"
                          else flf_alignment_line(render_ms, first_shot=1,
                                                  last_shot=len(beats))
                          if mode == "flf" else ""),
            "subject_definitions": None,
            "summary": None,
            "retention_analysis": None,
            "description": description,
            "soundscape": soundscape,
            "music": music,
            "fmt_version": FMT_VERSION,
            "arms": arms,
        }
    return {
        "subject_definitions": "\n".join(defs),
        "summary": summary,
        "retention_analysis": "\n".join(ret),
        "description": description,
        "soundscape": soundscape,
        "music": music,
        "fmt_version": FMT_VERSION,
        **({"arms": arms} if arms else {}),
    }


def _lyrics_in_shot(beat, lyrics, warmup_ms):
    if not lyrics:
        return []
    b0 = beat["start_ms"] + warmup_ms
    b1 = b0 + beat["duration_ms"]
    return [l for l in lyrics if l["t0_ms"] < b1 and l["t1_ms"] > b0]

def _locked_audio_clause(beat, i, present, subj_no, speaker_ids, lyrics,
                         warmup_ms, lip_sync, vocal_who=None, verb="sings"):
    """Per-shot audio handling for a fully-copied audio track.

    `verb` is "sings" for the MV master track (the historical wording, kept
    byte-identical) and "says" for a dialogue spine — the official dialogue
    grammar's own verb, with the mouths-closed lines phrased affirmatively."""
    spoken = verb != "sings"
    explicit = beat.get("dialogue") or []
    in_window = _lyrics_in_shot(beat, lyrics, warmup_ms)
    who_of = vocal_who or (lambda nm: (f"<Subject {subj_no[nm]}> ({nm})"
                                       if subj_no.get(nm) else nm or "The performer"))
    if lip_sync:
        out = ""
        if explicit:
            for d in explicit:
                sid = speaker_ids.get(d.get("speaker"))
                who = who_of(d.get("speaker") or "The performer")
                lang = d.get("language", "English")
                # `at_ms` is the line's MEASURED start inside this shot (the
                # dialogue-spine retime writes it). Said only when the line
                # starts noticeably after the cut: after retiming most lines
                # begin at their own cut, and stamping "0.1s in" on those is
                # a second clock for H3 to reconcile against the first. FMT 18.
                at = d.get("at_ms")
                when = (f", beginning about {at / 1000:.1f}s into this shot"
                        if isinstance(at, (int, float)) and at >= 400 else "")
                evt = _event_lead(d)
                if d.get("offscreen"):
                    # The DP's V.O. cutaway on the locked path: the track
                    # carries the words either way, so the win here is
                    # diarization — the model is told outright that no
                    # on-screen mouth belongs to this line, instead of
                    # hunting for one (the frozen-grin failure mode).
                    out += (f" {who} ({sid or 'S1'}){evt} {verb} in an off-screen "
                            f"voiceover heard from <Audio 1>{when}: "
                            f"<d>[{lang}] {_spoken(d)}</d> No one on screen "
                            f"mouths this line; every visible mouth stays "
                            f"completely closed while it plays.")
                else:
                    out += (f" {who} ({sid or 'S1'}){evt} {verb}, precisely lip-synced to "
                            f"<Audio 1>{when}: <d>[{lang}] {_spoken(d)}</d>")
            if spoken:
                listeners = [nm for nm in (beat.get("cast_names") or [])
                             if subj_no.get(nm) and nm not in
                             {(d.get("speaker") or "").split(" — ")[0].strip()
                              for d in explicit}]
                if len(listeners) == 1:
                    out += (f" {listeners[0]} listens with their mouth closed, "
                            f"reacting to what is said.")
                elif listeners:
                    out += (f" {', '.join(listeners)} listen with mouths closed, "
                            f"reacting to what is said.")
        elif in_window and present and (beat.get("cast_names") or []):
            # Who performs the overlapping lyric, in order of authority:
            # the lyric's own named singer, then a singer-flagged cast member
            # of this beat, then the first present cast member (legacy). A
            # marked singer is why the wrong face stops mouthing the chorus.
            in_beat = [nm for nm in beat["cast_names"] if nm in subj_no]
            l = in_window[0]
            lyric_singer = next((nm for nm in in_beat
                                 if nm.lower() == str(l.get("singer") or "").lower()), None)
            flagged = next((c["name"] for c in present
                            if c.get("singer") and c["name"] in in_beat), None)
            name = lyric_singer or flagged or (in_beat[0] if in_beat else None)
            if name:
                out += (f" {who_of(name)} "
                        f"({speaker_ids[name]}) sings, precisely lip-synced to "
                        f"<Audio 1>: <d>[English] {l['text']}</d>")
                others = [nm for nm in in_beat if nm != name]
                if others:
                    out += (f" {', '.join(others)} do not sing; their mouths stay "
                            f"closed." if len(others) > 1 else
                            f" {others[0]} does not sing; their mouth stays closed.")
            else:
                out += (" Every mouth on screen stays closed during this shot."
                        if spoken else
                        " No one on screen sings during this shot; every mouth "
                        "stays closed.")
        else:
            out += (" Every mouth on screen stays closed during this shot."
                    if spoken else
                    " No one on screen sings during this shot; every mouth stays closed.")
        return out
    # lip_sync off — the documented no-new-speaker construction: the track is
    # the only vocal source, motion syncs to it, mouths never sing.
    if in_window:
        l = in_window[0]
        return (f" When <Audio 1> reaches the phrase <d>[English] {l['text']}</d>, "
                f"the action lands on that accent without anyone singing; every "
                f"mouth stays closed.")
    return " No vocals are performed on screen; every mouth stays closed."


def flf_alignment_line(duration_ms: int, *, first_shot: int = 1, last_shot: int | None = None) -> str:
    """Official FL2VA instruction line (must be the prompt's first line)."""
    sec = f"{duration_ms / 1000:.2f}"
    ls = last_shot or first_shot
    return (f"How the reference pictures align with the target video — "
            f"Picture 1 (from Shot {first_shot}) aligns with the 0.00-second mark "
            f"of the target video; Picture 2 (from Shot {ls}) aligns with the "
            f"{sec}-second mark of the target video.")


def compile_video_edit(instruction: str, *, n_ref_images: int = 0) -> dict:
    """The ref-mode envelope for a prompt-based VIDEO EDIT, compiled
    deterministically — invariant #6's shape applied to `handle_video_edit`.

    For its whole life that handler sent the user's sentence plus one appended
    declaration, i.e. bare prose — and the vendor's own full-reference guide
    (director/knowledge/h3_official_ref_mode.md, shipped verbatim) says an edit
    is a six-section rewrite whose summary opens `[video editing]` with `The
    target video is an edited version of <Video 1>.` and whose retention says
    what is preserved. The envelope is what NAMES the references — the same
    mechanism that made director-written panels beat panel prose 8/8 — so the
    edit instruction rides inside the format the model was trained to read,
    with everything not named declared held.

    Label numbering is the node's own presentation order (images first, then
    each soundtrack's <Audio j> immediately before its <Video k>): with
    `n_ref_images` pictures staged, the source is always <Video 1> and its
    soundtrack <Audio 1>, because it is the only video and the only audio.
    `audio reuse` is declared because the wiring always stages the source's
    soundtrack alongside its frames (VHS slot 2) — an edit keeps the take's
    own sound. The instruction itself is passed VERBATIM: this compiles the
    envelope around the user's words, it never rewrites them.
    """
    change = " ".join((instruction or "").split()).rstrip(".") or \
        "recreate the source video faithfully"
    defs = []
    for i in range(1, max(0, int(n_ref_images)) + 1):
        defs.append(f"<Picture {i}> is a reference image for the requested "
                    f"change; follow its rendering where the instruction "
                    f"names it, not its framing.")
    defs.append("<Video 1> is the source video for the target video edit.")
    defs.append("<Audio 1> is the synchronized audio track of <Video 1> and "
                "is reused in the target video.")
    return {
        "subject_definitions": "\n".join(defs),
        "summary": (f"[video editing + audio reuse] The target video is an "
                    f"edited version of <Video 1>. The one change: {change}."),
        "retention_analysis": (
            "<Video 1> is fully preserved — the same shots, framing, camera "
            "movement, subjects, actions, timing and pacing as the source — "
            "except where the requested change applies.\n"
            "<Audio 1> is directly reused as the target video's audio track."),
        "description": (
            f"The target video reproduces <Video 1> shot for shot: the same "
            f"composition, the same subjects in the same positions, the same "
            f"actions at the same timing, the same lighting and camera "
            f"movement. Exactly one change is applied: {change}. Everything "
            f"the change does not name matches <Video 1>."),
        "soundscape": ("Identical to <Audio 1> — the source video's own "
                       "soundtrack, reused unchanged."),
        "music": "N/A",
    }


# A `Picture N` the instruction names. Deliberately only the word the envelope
# itself emits: "image 2" and "reference 2" are things people write about the
# shot rather than about a slot, and a false positive here REFUSES a render
# that would have worked. The number is required for the same reason — "the
# picture she is holding" is prose, not a label.
_PICTURE_LABEL = re.compile(r"<?\s*\bpictures?\s*#?\s*(\d+)\s*>?", re.I)


def dangling_picture_refs(instruction: str, *, n_ref_images: int = 0) -> list:
    """The `Picture N` labels an instruction names that nothing will define.

    `compile_video_edit` defines `<Picture 1>`..`<Picture N>` for the images
    that were actually staged, and NAMING one is what binds the change to it —
    the same mechanism that made director-written panels beat panel prose. So
    the two failure modes are opposite and both silent: a staged picture the
    prompt never names is a picture the render ignores, and a name with no
    picture behind it is an instruction pointing at nothing. The second is the
    one measured in the wild: the modal's edit reference grid starts EMPTY and
    is session-local (it deliberately does not inherit the block's staged
    set), so "she should be holding the photo in Picture 1" with nothing added
    to that grid compiled an envelope with no `<Picture …>` definition at all
    and rendered the take back unchanged.

    Returned rather than raised so each caller can choose: the worker refuses
    (a render that cannot do what was asked is minutes of GPU time and a take
    nobody wanted), and the browser twin `danglingPictureRefs` in
    src/lib/retake.ts says so before the button is pressed. Keep the two in
    step — a refusal only the pod makes is one the user meets after waiting.
    """
    want = {int(m.group(1)) for m in _PICTURE_LABEL.finditer(instruction or "")}
    have = max(0, int(n_ref_images or 0))
    return sorted(n for n in want if n < 1 or n > have)


def full_prompt_text(compiled: dict) -> str:
    """The exact string handed to the H3 conditioning node's prompt input.

    Two forms. The six sections when there are subject definitions (every
    reference-mode compile); otherwise the three core fields, led by the
    fl2va alignment line when the compile carries one — the vendor's rule is
    that it is the prompt's first line, then a blank line, then the fields."""
    if compiled.get("subject_definitions") is not None:
        return (
            "subject_definitions:\n" + compiled["subject_definitions"] +
            "\n\nsummary:\n" + compiled["summary"] +
            "\n\nretention_analysis:\n" + compiled["retention_analysis"] +
            "\n\ndetailed_description:\n" + compiled["description"] +
            "\n\noverall_soundscape:\n" + compiled["soundscape"] +
            "\n\nnon_diegetic_music:\n" + compiled["music"]
        )
    head = f"{compiled['alignment']}\n\n" if compiled.get("alignment") else ""
    return (
        head + "integrated_multimodal_description: " + compiled["description"] +
        "\n\noverall_soundscape: " + compiled["soundscape"] +
        "\n\nnon_diegetic_music: " + compiled["music"]
    )
