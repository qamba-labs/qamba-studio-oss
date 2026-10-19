"""Shot contracts: the ground truth a take is judged against.

Not prose — data, and not authored by an LLM: the storyboard already IS the
contract (shots, cast, dialogue, timing, environment, time of day). This
module just projects it into the flat structure the analyzers and the VLM
judge consume, so "did the take satisfy the plan" is a comparison against
fields, not an inference from a scene description.

Pure functions over dicts (no DB access) — testable off-pod. The worker
builds a contract at review time from the same rows master_pass compiled
from, so the two can never drift.
"""
import re

import vocal_events as VE

# H3 performs lines slowly — pauses, breath, reaction beats ride inside
# the utterance. 2.4 w/s matched read-aloud pace, not generated pace, and
# lines kept running out of shot (both takes of block 1).
WORDS_PER_SEC = 2.0
LINE_PAD_MS = 1200


def _words(text):
    return re.findall(r"[\w'’-]+", str(text or ""))


def build_contract(*, block, beats, cast, environment, scenes, project=None,
                   world=None, props=None):
    """block/beats/cast/environment/scenes: the same rows _load_context gives
    master_pass (beats ordered). `world` is the writer's world bible (the
    storyboard doc's `world`) — its vfx_language rides into the contract so
    the judge can hold every spell/effect to ONE design grammar. Returns the
    TakeContract dict."""
    content_ms = int(block["t_end_ms"]) - int(block["t_start_ms"])
    shots, dialogue, t = [], [], 0
    for i, b in enumerate(beats):
        dur = int(b["duration_ms"])
        cast_names = [n for n in ((b.get("meta") or {}).get("cast") or [])]
        positions = (b.get("meta") or {}).get("positions") or {}
        shots.append({
            "shot": i + 1,
            "t0_ms": t, "t1_ms": t + dur,
            "camera": b.get("camera"),
            "action": b.get("action"),
            "cast": cast_names,
            **({"positions": positions} if positions else {}),
            "beat": ((b.get("meta") or {}).get("beat") or {}).get("label"),
        })
        for d in (b.get("dialogue") or []):
            # "(sigh) It's good…" is performed as a sigh and then the words;
            # the ASR hears no "sigh", so the expected line is the words.
            line = VE.strip_events(d.get("line") or "")
            need = int(len(_words(line)) / WORDS_PER_SEC * 1000) + LINE_PAD_MS
            dialogue.append({
                "shot": i + 1,
                "speaker": (d.get("speaker") or "").split(" — ")[0].strip(),
                "line": line,
                "window_ms": [t, t + dur],
                "min_ms": need,
                # A deliberate V.O. cutaway: the judge must not fault the
                # speaker for being out of frame while this line plays.
                **({"offscreen": True} if d.get("offscreen") else {}),
            })
        t += dur
    scene_meta = (scenes[0].get("meta") or {}) if scenes else {}
    return {
        "block_idx": block.get("idx"),
        "content_ms": content_ms,
        "characters": [{"name": c["name"].split(" — ")[0].strip(),
                        "identity_line": c.get("identity_line") or c.get("summary")}
                       for c in cast],
        "environment": ({"name": environment.get("name"),
                         "identity_line": environment.get("identity_line")
                                          or environment.get("summary")}
                        if environment else None),
        "time_of_day": scene_meta.get("time"),
        "scene_type": scene_meta.get("type"),
        "purpose": scene_meta.get("purpose"),
        # The continuity director's stable scene map — what left/right/
        # opposite mean in this room. The judge holds observed geography to
        # it the same way it holds shots to `positions`.
        "geography": (scene_meta.get("blocking") or {}).get("map"),
        "chained": bool(block.get("chain_from_block_id")),
        "shots": shots,
        "dialogue": dialogue,
        "style": (project or {}).get("style"),
        "vfx_language": (world or {}).get("vfx_language"),
        # The designed object list (same source as the compile's equipment
        # line) — what PROP_MISMATCH is judged against.
        "props": [p.get("name") for p in (props or []) if p.get("name")] or None,
    }


def expected_transcript(contract):
    """The dialogue as one ordered list of expected utterances."""
    return [d["line"] for d in contract.get("dialogue") or []]


# --------------------------------------------------------- dialogue compare --
# Contractions expand on BOTH sides of the comparison: the script writes
# "I'm buying her name back", the ASR writes "I am …" (or the reverse), and
# token equality sees two different words where one was spoken.
_CONTRACTIONS = {
    "i'm": "i am", "i've": "i have", "i'll": "i will", "i'd": "i would",
    "you're": "you are", "you've": "you have", "you'll": "you will",
    "we're": "we are", "we've": "we have", "we'll": "we will",
    "they're": "they are", "they've": "they have", "they'll": "they will",
    "he's": "he is", "she's": "she is", "it's": "it is", "that's": "that is",
    "there's": "there is", "what's": "what is", "who's": "who is",
    "don't": "do not", "doesn't": "does not", "didn't": "did not",
    "can't": "cannot", "won't": "will not", "wouldn't": "would not",
    "couldn't": "could not", "shouldn't": "should not", "isn't": "is not",
    "aren't": "are not", "wasn't": "was not", "weren't": "were not",
    "haven't": "have not", "hasn't": "has not", "hadn't": "had not",
    "let's": "let us", "ain't": "is not",
}


def _norm(text):
    """Script text -> comparable words. An apostrophe INSIDE a word is a
    contraction and stays ("where's" expands below); one at a word's EDGE is a
    quotation mark and goes — the writer quotes speech as 'where's Jonah', and
    kept, "'where's" and "jonah'" can never equal what the ASR hears. Measured
    on Undertow b15 (2026-09-23): "…and it's 'where's Jonah'" spoken word for
    word scored 0.78 (DIALOGUE_PARTIAL) and only passed because its staged
    recording's transcript rescued it. Curly apostrophes fold to straight ones
    first, or "it’s" splits into "it" + "s"."""
    s = str(text or "").lower().replace("\u2019", "'").replace("\u2018", "'")
    out = []
    for t in re.sub(r"[^a-z0-9' ]+", " ", s).split():
        t = t.strip("'")
        if t:
            out.extend(_CONTRACTIONS.get(t, t).split())
    return out


_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven",
         "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
         "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy",
         "eighty", "ninety"]


def _num_words(n):
    """0..999999 -> spoken words. Written lines say numbers in words; the ASR
    writes digits — without this bridge a perfectly spoken money line scores
    0% coverage (live: '200,000 keeps her contracted' vs the contract's 'two
    hundred thousand…' burned a retake on a line that was fine)."""
    if n < 20:
        return [_ONES[n]]
    if n < 100:
        t, r = divmod(n, 10)
        return [_TENS[t]] + ([_ONES[r]] if r else [])
    if n < 1000:
        h, r = divmod(n, 100)
        return [_ONES[h], "hundred"] + (_num_words(r) if r else [])
    t, r = divmod(n, 1000)
    return _num_words(t) + ["thousand"] + (_num_words(r) if r else [])


def _expand_digits(tok):
    """One stream token -> the word sequence a script would write. '200,000'
    -> ['two','hundred','thousand']; '2.5' -> ['two','point','five'];
    '$250' -> ['two','hundred','fifty']; non-numeric tokens pass through."""
    t = tok.lstrip("$€£").replace(",", "")
    # Hyphenated pairs: the script's "fifty-fifty" / "sixty-forty" arrives
    # as '50-50' / '60-40' (measured live on every one of Dex's odds lines).
    if re.fullmatch(r"\d{1,3}(-\d{1,3})+", t):
        out = []
        for part in t.split("-"):
            out += _num_words(int(part))
        return out
    if not t or not re.fullmatch(r"\d+(\.\d+)?%?", t):
        return [tok]
    out = []
    pct = t.endswith("%")
    if pct:
        t = t[:-1]
    if "." in t:
        whole, frac = t.split(".", 1)
        out += _num_words(min(int(whole or 0), 999999)) + ["point"]
        out += [_ONES[int(d)] for d in frac[:4]]
    else:
        out += _num_words(min(int(t), 999999))
    if pct:
        out.append("percent")
    # Spoken tens-pairs collapse into one 4-digit token ("sixty-forty" ->
    # '4060', measured live on an odds line). Append the pair reading as
    # alternative pieces — the gap-tolerant matcher skips whichever reading
    # the line doesn't use.
    if re.fullmatch(r"\d{4}", t):
        a, b = int(t[:2]), int(t[2:])
        if a >= 10 and b >= 10:
            out += _num_words(a) + _num_words(b)
    return out


def spine_fractions(spine_lines, t0_ms, t1_ms):
    """How much of each spine line lives INSIDE [t0_ms, t1_ms) -> {norm: frac}.

    A dialogue-spine block's audio is one continuous recording, and a line
    whose tail crosses the block's end COMPLETES IN THE NEXT BLOCK — the
    design's graceful case, seamless in the assembled episode. The reviewer's
    contract gives the OWNING block the whole line, so it measured that case
    as DIALOGUE_CUTOFF and queued an auto-retake that cannot win: the audio
    is the spine, identical in every take, so the retake measures the
    identical "cutoff" and is discarded — pure GPU spend. Measured on THE
    LATE SHIFT b4: "Behind the umbrellas. Red case—" spans 36574..39034
    against a block ending 38784, coverage 0.8 heard, retake fired.

    Keyed by the line's normalized text (what `compare_dialogue` aligns on).
    Only fractions meaningfully below 1 are returned — a line fully inside
    its block keeps the ordinary scoring. Pure.
    """
    out = {}
    for l in spine_lines or []:
        t0, t1 = int(l.get("t0_ms") or 0), int(l.get("t1_ms") or 0)
        if t1 <= t0 or t1 <= t0_ms or t0 >= t1_ms:
            continue
        frac = (min(t1, t1_ms) - max(t0, t0_ms)) / (t1 - t0)
        if frac < 0.98:
            key = " ".join(_norm(l.get("line") or ""))
            if key:
                out[key] = round(frac, 3)
    return out


def _dlg_evidence(hit, expected, end_s=None):
    """Where a dialogue issue's evidence sits, in ms on the take's clock.

    The words that WERE heard when there are any (measured), else the line's
    planned window from the contract (the ASR heard nothing there — the
    absence is the evidence). `end_s` stretches a cutoff to the cut itself,
    because the defect is the gap between the last heard word and the end."""
    if hit:
        t0 = hit[0]["s"] * 1000
        t1 = (end_s if end_s is not None else hit[-1]["e"]) * 1000
        return {"evidence_ms": [int(round(t0)), int(round(max(t0, t1)))],
                "evidence": {"source": "asr", "basis": "measured"}}
    if expected and len(expected) == 2:
        return {"evidence_ms": [int(expected[0]), int(expected[1])],
                "evidence": {"source": "asr", "basis": "expected-window"}}
    return {}


RELISTEN_CODES = ("DIALOGUE_MISSING", "DIALOGUE_CUTOFF", "DIALOGUE_PARTIAL")
RELISTEN_PAD_S = 0.6


def relisten_windows(issues, content_s):
    """(t0, t1) seconds to re-hear, one per flagged dialogue issue: its evidence padded either side,
    clipped to the take, overlapping windows merged."""
    wins = []
    for i in issues or []:
        ev = i.get("evidence_ms") or []
        if i.get("code") not in RELISTEN_CODES or len(ev) != 2:
            continue
        a = max(0.0, ev[0] / 1000 - RELISTEN_PAD_S)
        b = ev[1] / 1000 + RELISTEN_PAD_S
        if content_s:
            b = min(b, content_s)
        if b > a:
            wins.append([a, b])
    wins.sort()
    merged = []
    for a, b in wins:
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [tuple(w) for w in merged]


def splice_words(asr_words, window, heard):
    """The whole-take words with one window's words replaced by what re-hearing it produced (both are
    transcriptions of the same stretch of audio; the window's is on the take's clock too)."""
    a, b = window
    keep = [w for w in asr_words or [] if not a <= (w["start"] + w["end"]) / 2 <= b]
    return sorted(keep + list(heard or []), key=lambda w: w["start"])


def _cov(m):
    return float((m or {}).get("coverage") or 0)


def _touches(issue, window):
    ev = issue.get("evidence_ms") or []
    return len(ev) == 2 and ev[0] / 1000 <= window[1] and ev[1] / 1000 >= window[0]


def relisten_dialogue(contract, asr_words, matches, issues, hear, **kw):
    """Re-hear every line the whole-take pass flagged MISSING, CUTOFF or PARTIAL on its own window,
    UNPRIMED; a line its window hears whole (>= 0.9 coverage) is CLEARED. That is all it does.

    faster-whisper small over a whole take mishears the unusual word in a long line — "resync",
    "Lodestar" — and a partial there is a correction that cannot win: EP01 v2 b7's whole take read
    "Nothing we've got can resync it." as "…can't rethink it" (DIALOGUE_PARTIAL); its window alone
    heard "can re -sync it". Unprimed on purpose: a pass given the script can only confirm what it
    was told.

    It never re-judges a line it did not clear. A short window heard with VAD off is a DIFFERENT
    transcription of the same audio, not a better one, and letting it rewrite verdicts it could not
    overturn changed 41 of the labelled eval's 142 clips (scripts/review_eval.py, 2026-09-25): two
    "late" takes' DIALOGUE_CUTOFF became MISSING, and a repeat was relocated onto the very line it
    repeats. So the second judgement is used for the cleared lines only — their matches and their
    own issues — while every other line keeps its first verdict object for object; the words are
    spliced only in the windows that cleared something (echo and repeat read them next); and
    EXTRA_SPEECH, which counts words outside every line's span, is recounted against the merged
    spans, since a misheard line's unmatched words were being counted as speech outside it.
    `hear(t0_s, t1_s)` returning None (no model) leaves everything as it was.
    -> (matches, issues, words, cleared): unchanged objects when nothing was cleared."""
    content_s = (contract.get("content_ms") or 0) / 1000
    wins = relisten_windows(issues, content_s)
    if not wins:
        return matches, issues, asr_words, 0
    own = []
    m0, i0 = compare_dialogue(contract, asr_words, line_of=own, **kw)
    if (len(m0) != len(matches or [])
            or [i.get("code") for i in i0] != [i.get("code") for i in issues or []]):
        return matches, issues, asr_words, 0          # not the judgement it was handed
    heard = [(w, got) for w, got in ((w, hear(*w)) for w in wins) if got is not None]
    if not heard:
        return matches, issues, asr_words, 0
    spliced = list(asr_words or [])
    for w, got in heard:
        spliced = splice_words(spliced, w, got)
    m2, _i2 = compare_dialogue(contract, spliced, **kw)
    cleared = {k for k, (a, b) in enumerate(zip(matches, m2)) if _cov(b) >= 0.9 > _cov(a)}
    # Splice only the windows that hold a cleared line's flag, and judge that stream.
    keep = [(w, got) for w, got in heard
            if any(own[n] in cleared and iss.get("code") in RELISTEN_CODES and _touches(iss, w)
                   for n, iss in enumerate(issues))]
    words = list(asr_words or [])
    for w, got in keep:
        words = splice_words(words, w, got)
    own3 = []
    m3, i3 = compare_dialogue(contract, words, line_of=own3, **kw) if keep else ([], [])
    cleared = {k for k in cleared if k < len(m3) and _cov(m3[k]) >= 0.9}
    if not cleared:
        return matches, issues, asr_words, 0
    out_m = [dict(m3[k], relistened=True) if k in cleared else m for k, m in enumerate(matches)]
    out_i = []
    for k in range(len(matches)):
        src, owners = (i3, own3) if k in cleared else (issues, own)
        out_i += [iss for n, iss in enumerate(src) if owners[n] == k]
    out_i += [iss for n, iss in enumerate(issues)
              if own[n] is None and iss.get("code") != "EXTRA_SPEECH"]
    xs = _extra_speech(contract, _asr_stream(words), out_m, kw.get("spine_frac"))
    if xs:
        out_i.append(xs)
    return out_m, out_i, words, len(cleared)


def _tight_tail(d, hit, content_s):
    """A line whose last word ends under 0.25 s before the cut (low: a polish note)."""
    return {"code": "DIALOGUE_TIGHT_TAIL", "severity": "low",
            "detail": f'{d["speaker"]}: last word ends '
                      f"{content_s - hit[-1]['e']:.2f}s before the cut",
            "evidence_ms": [int(round(hit[-1]["e"] * 1000)), int(round(content_s * 1000))],
            "evidence": {"source": "asr", "basis": "measured"}}


def _asr_stream(asr_words):
    """ASR words -> the token stream compare_dialogue aligns against.

    faster-whisper words arrive with LEADING SPACES (" You") — strip
    whitespace before punctuation or every word mismatches and a perfectly
    spoken line scores 0% coverage (live block 0 did exactly that). Its WORD
    tokens also split numbers: '$200,000' arrives as '$200' + ',000' (measured
    live: the fragments expanded to 'two hundred' + 'zero' and a spoken money
    line scored 18%), and '22%' arrives as '22' + '%' (measured on Undertow
    b107, 2026-09-24: "Veil at twenty-two percent" lost "percent", and with one
    misheard word beside it the line fell under 0.9 and read DIALOGUE_PARTIAL
    on a take that said every word). Fragments merge back into one token
    first, then digits expand to their spoken words ('250' -> two hundred
    fifty), each piece sharing the merged token's stamps."""
    toks = []
    for w in (asr_words or []):
        raw = str(w.get("word", "")).strip().replace("\u2019", "'").replace("\u2018", "'")
        if not raw:
            continue
        # rstrip first: the full strip eats a continuation token's LEADING
        # comma (',000' -> '000') before the merge check can see it.
        lead = raw.lower().rstrip(".,!?…\"'“”")
        base = lead.lstrip(".,!?…\"'“”")
        prev = toks[-1] if toks else None
        if (prev and re.fullmatch(r",\d{3}", lead)
                and re.fullmatch(r"[$€£]?[\d,]+", prev["w"])):
            prev["w"] += lead
            prev["e"] = w["end"]
        elif prev and lead == "%" and re.fullmatch(r"[$€£]?\d[\d,.]*", prev["w"]):
            prev["w"] += "%"
            prev["e"] = w["end"]
        elif base:
            toks.append({"w": base, "s": w["start"], "e": w["end"]})
    # Contractions expand on the STREAM side too — the header note always
    # promised "both sides", but only `want` went through _norm, so the ASR's
    # "wasn't" could never equal the script's "was"+"not". Measured live
    # (AFTERLIGHT exchange alignment): one early contraction made the old
    # unbounded scan below consume the whole stream hunting for "was", and
    # every later line then scored 0% — 8/8 "unmatched" on a verbatim take.
    return [{"w": piece, "s": t["s"], "e": t["e"]}
            for t in toks
            for p0 in _CONTRACTIONS.get(t["w"], t["w"]).split()
            for piece in _expand_digits(p0)]


def _heard_words(text):
    """A staged recording's own TRANSCRIPT -> words comparable with the take's
    stream. It is the same ASR's output, so it is tokenized the way the stream
    is — NOT through `_norm`, which is for written script: `_norm` keeps '22'
    as a digit and drops the '%', while the stream expands '22%' to 'twenty two
    percent', so a recording transcribed with a number could never match the
    take that reproduced it (Undertow b107: the recording's "Veil at 22%." gave
    '22', the take gave 'twenty two', and the rescue scored the line 7/8 with
    '22' named as the word that went unspoken). A transcript's free-standing
    punctuation (a dash between clauses) is dropped, as `_norm` did: counted as
    a word it can only lower the recording's score."""
    return [t["w"] for t in _asr_stream(
        [{"word": w, "start": 0.0, "end": 0.0} for w in str(text or "").split()])
            if re.search(r"[a-z0-9]", t["w"])]


# A run of unheard words may still have been SAID: on a short or unusual phrase
# the ASR hears another word sequence that sounds the same. Measured on
# Undertow b109 (2026-09-24): Jonah's "Course it is." came back "Corset is" at
# the line's planned moment — 1 of 3 words, DIALOGUE_MISSING (high), and an
# automatic correction that could never win (its staged recording itself
# transcribes as "CORE CITIES"). The eval's clean "Jonah Okafor…" take is the
# same failure one word long ("Orkafor"). Such a run is counted as heard when
# the words the ASR put in its place carry its LETTERS, in order: at least
# SOUNDALIKE_MIN of the unheard words' letters, and most of theirs (so a long
# stretch of babble cannot cover a line by accident). Only a run with a heard
# word AFTER it is rescued — the line's head or middle. An unheard TAIL is the
# cutoff signature and is never rescued, and a word the take simply skipped
# leaves nothing in its place to rescue it.
SOUNDALIKE_MIN = 0.75
SOUNDALIKE_GAP_SHARE = 0.6


def _letters(words):
    return "".join(c for w in words for c in w if c.isalnum())


def _lcs(a, b):
    """Length of the longest common subsequence of two short strings."""
    prev = [0] * (len(b) + 1)
    for ca in a:
        cur = [0]
        for jb, cb in enumerate(b):
            cur.append(prev[jb] + 1 if ca == cb else max(prev[jb + 1], cur[jb]))
        prev = cur
    return prev[-1]


def _soundalike(want, where, stream, floor):
    """want: a line's words; where: the stream index each aligned to (None =
    unheard); floor: the first stream index no earlier line claimed.
    -> (indices into `want` rescued, the stream tokens heard in their place)."""
    rescued, carried = set(), []
    prev_k, j, n = floor - 1, 0, len(want)
    while j < n:
        if where[j] is not None:
            prev_k = where[j]
            j += 1
            continue
        k = j
        while k < n and where[k] is None:
            k += 1
        if k == n:                  # the tail: cutoff territory, never rescued
            break
        gap = stream[prev_k + 1: where[k]]
        if j == 0:                  # the head: only the tokens right before its first heard word
            gap = gap[-(k - j + 1):]
        want_l, gap_l = _letters(want[j:k]), _letters(t["w"] for t in gap)
        if want_l and gap_l and len(gap_l) <= 1.5 * len(want_l) + 2:
            common = _lcs(want_l, gap_l)
            if (common >= SOUNDALIKE_MIN * len(want_l)
                    and common >= SOUNDALIKE_GAP_SHARE * len(gap_l)):
                rescued.update(range(j, k))
                carried += gap
        j = k
    return rescued, carried


def compare_dialogue(contract, asr_words, spine_frac=None, heard=None, soundalike=True,
                     line_of=None):
    """Expected lines vs ASR word stream -> issues.

    asr_words: [{word, start (s), end (s)}] from the transcriber. Word-level
    greedy alignment per line: find the line's words in order in the stream
    (allowing gaps), then judge coverage and where the tail landed. This is
    what turns "she got cut off" from a feeling into DIALOGUE_CUTOFF with the
    missing words named.

    `spine_frac` ({normalized line: fraction inside this block}, from
    `spine_fractions`) is the dialogue spine's escape hatch: a line that only
    partly lives in this block is judged against the part that does, and its
    crossing tail is a continuation, not a cutoff.

    `heard` ({script line: the staged RECORDING's own transcript}) is the
    placed-recording escape hatch. A line staged as a recording is judged
    against what that recording sounds like to this same ASR as well as
    against the script, and keeps the better score. Without it an invented
    name is a guaranteed miss: measured on Undertow b7 (2026-09-23), Breeze's
    recording of "Adaeze's master Lodestar can." itself transcribes as
    "Adizis must allow to start again.", the take reproduced it word for word,
    and the script-only comparison scored 0% and queued a correction that
    could never win — every take carries the same recording.

    `soundalike` (default on) counts a run of unheard words as heard when the
    words the ASR put in its place carry their letters (see `_soundalike`); the
    match then carries `soundalike` = what was heard. The echo check turns it
    off: a previous line is matched on its own words only.

    `line_of`, when a list, is filled with each issue's owner — the index into
    `matches` of the line it judges, None for a take-level one (EXTRA_SPEECH) —
    so a caller can replace one line's verdict and keep the rest
    (`relisten_dialogue`). The return value is unchanged by it.
    """
    stream = _asr_stream(asr_words)
    issues, matches = [], []
    owner = []                       # issue index -> matches index (None: the take's)
    cursor = 0
    content_s = (contract.get("content_ms") or 0) / 1000
    # An unheard word is SKIPPED, never chased to the end of the stream: the
    # search window is wide while seeking a line's first word and tight once
    # anchored, so one bad word costs itself, not every line after it. The
    # anchored window is deliberately small — consecutive words of one line
    # are adjacent in speech, and a wider window let a missing word match its
    # twin in the NEXT line instead (6 still covers the tens-pair digit
    # expansion, whose alternative reading sits 4 tokens out).
    WIN_SEEK, WIN_ANCHORED = 40, 6

    def align(want, start, floor):
        hit, missed, where = [], [], []
        i, j = start, 0
        while j < len(want):
            win = WIN_ANCHORED if hit else WIN_SEEK
            k = next((x for x in range(i, min(i + win, len(stream)))
                      if stream[x]["w"] == want[j]
                      or (len(want[j]) > 3 and want[j] in stream[x]["w"])), None)
            if k is None:
                missed.append(want[j])
            else:
                hit.append(stream[k])
                i = k + 1
            where.append(k)
            j += 1
        carried = []
        if soundalike and missed and hit:
            rescued, carried = _soundalike(want, where, stream, floor)
            if rescued:
                missed = [w for x, w in enumerate(want) if where[x] is None and x not in rescued]
        return hit, missed, i, carried

    heard_as = {" ".join(_norm(k)): v for k, v in (heard or {}).items() if v}
    floor = 0                        # the first stream token no earlier line claimed
    for d in contract.get("dialogue") or []:
        # Every issue since the last line started is that line's (the body `continue`s).
        owner.extend([len(matches) - 1] * (len(issues) - len(owner)))
        want = _norm(d["line"])
        if not want:
            continue
        hit, missed, i, carried = align(want, cursor, floor)
        coverage = (len(want) - len(missed)) / len(want)
        basis = None
        aligned = want               # the word list the kept alignment was made against
        alt = _heard_words(heard_as.get(" ".join(want)))
        if alt and coverage < 0.9:
            h2, m2, i2, c2 = align(alt, cursor, floor)
            cov2 = (len(alt) - len(m2)) / len(alt)
            if cov2 > coverage:
                hit, missed, i, carried, coverage, basis = h2, m2, i2, c2, cov2, "recording"
                aligned = alt
        entry = {"speaker": d["speaker"], "line": d["line"], "coverage": round(coverage, 2)}
        if basis:
            entry["basis"] = basis
        if carried:
            entry["soundalike"] = " ".join(t["w"] for t in carried)[:60]
        if hit:
            entry["t0"] = round(min(t["s"] for t in hit + carried), 2)
            entry["t1"] = round(hit[-1]["e"], 2)
            cursor = max(cursor, i - 1)
            floor = i
        matches.append(entry)
        frac = (spine_frac or {}).get(" ".join(want))
        if frac is not None:
            # The spine put only `frac` of this line inside this block; the
            # rest plays in its neighbour and reconstructs at the join. Judge
            # the words that COULD be here, and never call the crossing tail
            # a cutoff. A shortfall well below the fraction is still real.
            if coverage >= max(0.35, frac - 0.15):
                entry["continues"] = True
                continue
        near_end = bool(hit) and content_s - hit[-1]["e"] < 1.0
        # Less than half heard, the line's LAST word unheard, and too little
        # time left after the last heard word for the unheard ones to have
        # been said (at WORDS_PER_SEC): the line did not go missing, it ran
        # out of shot. Reported as MISSING, its instruction ("the line was
        # never spoken — check the binding") sends the editor to the wrong
        # fix; CUTOFF's ("give the line room") is the one that works.
        # Measured on Undertow's labelled eval (scripts/review_eval.py,
        # 2026-09-23): 5 of 7 takes whose last line was pushed 40% past the
        # end read as MISSING. A fixed "within 1 s of the cut" is not the
        # test: faster-whisper drops the last ~1.3 s of speech before a file
        # ends (2 of those 7), so the heard part stops short of the cut.
        # Two heard words at least — one common word is not a line.
        ran_out = (bool(hit) and len(hit) >= 2 and want[-1] in missed
                   and content_s - hit[-1]["e"] < max(1.0, len(missed) / WORDS_PER_SEC))
        if coverage < 0.5 and ran_out:
            missing = " ".join(missed)[:60]
            issues.append({"code": "DIALOGUE_CUTOFF", "severity": "high",
                           "detail": f'{d["speaker"]}: only {int(coverage * 100)}% of the '
                                     f'line was spoken before the segment ended — '
                                     f'"{missing}" ran past the cut',
                           **_dlg_evidence(hit, d.get("window_ms"), end_s=content_s)})
        elif coverage < 0.5:
            issues.append({"code": "DIALOGUE_MISSING", "severity": "high",
                           "detail": f'{d["speaker"]}: "{d["line"][:60]}" — only '
                                     f"{int(coverage * 100)}% of the words were spoken",
                           **_dlg_evidence(hit, d.get("window_ms"))})
        elif coverage < 0.9:
            missing = " ".join(missed)[:60]
            # A CUTOFF is the line's TAIL unheard at the cut. A word missed MID-line — a name
            # the ASR spells its own way — is PARTIAL even when the line ends near the cut:
            # measured on the reviewer's labelled eval (24 bases, 2026-09-24), a clean take
            # heard as "Jonah Orkafor, and the engineer who shut my lane." scored
            # DIALOGUE_CUTOFF ("line ends 'okafor' unspoken"), a high-severity code whose
            # correction cannot win — the take is fine.
            cutoff = near_end and aligned[-1] in missed
            issues.append({"code": "DIALOGUE_CUTOFF" if cutoff else "DIALOGUE_PARTIAL",
                           "severity": "high" if cutoff else "medium",
                           "detail": (f'{d["speaker"]}: line ends "{missing}" unspoken — '
                                      f'trailing words ran past the segment end' if cutoff else
                                      f'{d["speaker"]}: "{missing}" unheard in the line'),
                           **_dlg_evidence(hit, d.get("window_ms"),
                                           end_s=content_s if cutoff else None)})
            # ...and a line whose LAST word was heard can still end tight against the
            # cut: a misheard name mid-line must not hide that (the eval's "tight"
            # variants of "Jonah Okafor…" and "Bram. Please…" lost it to the PARTIAL).
            if not cutoff and aligned[-1] not in missed and content_s - hit[-1]["e"] < 0.25:
                issues.append(_tight_tail(d, hit, content_s))
        elif hit and content_s - hit[-1]["e"] < 0.25:
            issues.append(_tight_tail(d, hit, content_s))
    # Words spoken OUTSIDE every line the block scripted — babble ahead of a
    # line, a line started twice, invented words after it. Measured on
    # Undertow's pilot, all passing the per-line coverage above: b13 "Pim?
    # Where's Jonah?" then "Up his? Frinding him. They've run some t-", b8's
    # line then "The next tracks have sent me a relic.", b7 "…the next
    # segment" — the closing sentence of its own prompt. Not on the spine's
    # locked path, where a neighbour's crossing line legitimately sits in the
    # slice. A RETAKE at six words or more: at a fixed seed H3's audio barely
    # moves with the prompt (Undertow b14 came back word-for-word identical
    # with a different told onset and a different motion context), so a fresh
    # roll is the fix that works, and the correction ledger still caps it. The
    # market scene's crowd transcribed as no words at all, so ambience is not
    # what this counts; under six words (a restart's fragment) says nothing.
    # Only when EVERY scripted line was found: with a line unrecognised, the
    # words around it may be that line misheard, and DIALOGUE_MISSING already
    # says what matters.
    owner.extend([len(matches) - 1] * (len(issues) - len(owner)))
    xs = _extra_speech(contract, stream, matches, spine_frac)
    if xs:
        issues.append(xs)
    # words spoken that belong to no expected line — hallucinated dialogue
    talk = [w for w in stream if not _is_laugh(w["w"])]
    if talk and not contract.get("dialogue"):
        spoken = " ".join(w["w"] for w in talk[:20])
        if len(talk) > UNSCRIPTED_SPEECH_WORDS:
            issues.append({"code": "UNSCRIPTED_SPEECH", "severity": "medium",
                           "detail": f'speech in a dialogue-free block: "{spoken[:70]}…"',
                           "evidence_ms": [int(round(talk[0]["s"] * 1000)),
                                           int(round(talk[min(19, len(talk) - 1)]["e"] * 1000))],
                           "evidence": {"source": "asr", "basis": "measured"}})
    owner.extend([None] * (len(issues) - len(owner)))
    if line_of is not None:
        line_of[:] = owner
    return matches, issues


def _extra_speech(contract, stream, matches, spine_frac=None):
    """EXTRA_SPEECH for a token stream judged against these line matches, or None — the words
    outside every line's span (compare_dialogue's comment above its call says why and when)."""
    spans = [(m["t0"] - STRAY_PAD_S, m["t1"] + STRAY_PAD_S) for m in matches
             if m.get("t0") is not None and m.get("t1") is not None]
    if not (stream and contract.get("dialogue") and spine_frac is None
            and spans and len(spans) == len(matches)):
        return None
    extra = [w for w in stream
             if not any(a <= (w["s"] + w["e"]) / 2 <= b for a, b in spans)
             and not _is_laugh(w["w"])]
    if len(extra) < EXTRA_SPEECH_WORDS:
        return None
    said = " ".join(w["w"] for w in extra[:14])
    return {"code": "EXTRA_SPEECH", "severity": "high",
            "detail": f"{len(extra)} word(s) spoken outside every scripted line: "
                      f'"{said[:80]}"',
            "evidence_ms": [int(round(extra[0]["s"] * 1000)),
                            int(round(extra[-1]["e"] * 1000))],
            "evidence": {"source": "asr", "basis": "measured"}}


ECHO_MIN_COVERAGE = 0.7        # the previous line against the WHOLE stream
ECHO_RESIDUAL_COVERAGE = 0.6   # ...against speech no line of this block accounts for
ECHO_MIN_WORDS = 2


def echo_issues(contract, prev_lines, asr_words, own_matches=None):
    """Lines from the CHAINED-FROM block found spoken again in this take.

    A measurement, not a vibe: the previous block's closing lines are run
    through the same word-alignment as expected dialogue; one that is not
    also expected HERE but shows ≥70% of its words in order is an echo — the
    chained-continuation failure where H3 re-performs its predecessor's last
    line (in whichever mouth is handy) and squeezes this block's own dialogue
    past the cut. Caught live as the block 8→9 cascade: each take opened with
    the previous block's line and its own line went DIALOGUE_CUTOFF.

    `own_matches` (compare_dialogue's matches for THIS block) is where an echo
    actually is: in speech no line of this block accounts for. Searched there
    first, at a lower bar, because a short line loses a word to the ASR as
    often as not — measured on Undertow's labelled eval (2026-09-23): b15's
    take opened on b14's "Pim. Where's Jonah?", heard as "Pym, where's
    Jonah?", 2 of 3 words = 0.67 against the whole-stream 0.7, and three words
    is under EXTRA_SPEECH's floor, so it was invisible. The whole-stream bar
    cannot simply drop: that take's OWN line ends "…and it's 'where's
    Jonah'", an intended callback, which is 0.67 too. In the residual stream
    the callback is accounted for and the echo is not. The whole-stream pass
    still runs, so nothing it caught before is lost."""
    own = {" ".join(_norm(d.get("line"))) for d in (contract.get("dialogue") or [])}
    residual = None
    if own_matches is not None:
        spans = [(m["t0"] - 0.15, m["t1"] + 0.15) for m in own_matches
                 if m.get("t0") is not None and m.get("t1") is not None]
        residual = [w for w in asr_words or []
                    if not any(a <= (float(w.get("start", 0)) + float(w.get("end", 0))) / 2 <= b
                               for a, b in spans)]
    issues = []
    for pl in prev_lines or []:
        line = (pl.get("line") or "").strip()
        want = _norm(line)
        if len(want) < 3 or " ".join(want) in own:
            continue
        fake = {"content_ms": contract.get("content_ms"),
                "dialogue": [{"speaker": pl.get("speaker") or "?", "line": line}]}
        found = None
        if residual:
            m, _ = compare_dialogue(fake, residual, soundalike=False)
            if (m and m[0]["coverage"] >= ECHO_RESIDUAL_COVERAGE
                    and round(m[0]["coverage"] * len(want)) >= ECHO_MIN_WORDS):
                found = m[0]
        if found is None:
            m, _ = compare_dialogue(fake, asr_words, soundalike=False)
            if m and m[0]["coverage"] >= ECHO_MIN_COVERAGE:
                found = m[0]
        if found is not None:
            issues.append({
                "code": "DIALOGUE_ECHO", "severity": "high",
                "detail": f'the preceding block\'s line "{line[:60]}" is spoken '
                          f"again in this take ({int(found['coverage'] * 100)}% of "
                          f"its words, at {found.get('t0', '?')}s)",
                **({"evidence_ms": [int(round(found["t0"] * 1000)),
                                    int(round(found["t1"] * 1000))],
                    "evidence": {"source": "asr", "basis": "measured"}}
                   if found.get("t0") is not None and found.get("t1") is not None
                   else {})})
    return issues



REPEAT_MIN_COVERAGE = 0.7
REPEAT_MIN_WORDS = 3


def repeat_issues(contract, asr_words, own_matches, spine_frac=None):
    """A line of THIS block spoken a second time in its own take.

    The echo check's measurement pointed at the block's own lines: each line's
    words are aligned again over the speech no line of the block accounts for.
    Measured on Undertow b108 (2026-09-24): Mira's "We're almost at Seven." at
    0.3-2.0 s and again, word for word, at 3.6-6.0 s — 4 words outside every
    line, under EXTRA_SPEECH's floor of 6, and the echo check only looks at the
    PREVIOUS block, so the review raised nothing. MEDIUM, never a retake by
    itself: a repeat can play (a breathless double) or be cut in the edit, and
    that is a decision to show, not a roll to spend. Not on the spine's locked
    path, where a neighbour's crossing line legitimately sits in the slice."""
    if spine_frac is not None or not own_matches:
        return []
    spans = [(m["t0"] - 0.15, m["t1"] + 0.15) for m in own_matches
             if m.get("t0") is not None and m.get("t1") is not None]
    if not spans:
        return []
    residual = [w for w in asr_words or []
                if not any(a <= (float(w.get("start", 0)) + float(w.get("end", 0))) / 2 <= b
                           for a, b in spans)]
    issues = []
    for m in own_matches:
        want = _norm(m.get("line"))
        if len(want) < REPEAT_MIN_WORDS or m.get("t0") is None or not residual:
            continue
        fake = {"content_ms": contract.get("content_ms"),
                "dialogue": [{"speaker": m.get("speaker") or "?", "line": m["line"]}]}
        again, _ = compare_dialogue(fake, residual, soundalike=False)
        if not again or again[0].get("t0") is None:
            continue
        cov = again[0]["coverage"]
        if cov >= REPEAT_MIN_COVERAGE and round(cov * len(want)) >= REPEAT_MIN_WORDS:
            issues.append({
                "code": "DIALOGUE_REPEAT", "severity": "medium",
                "detail": f'{m.get("speaker")}: "{m["line"][:60]}" is spoken again in this take '
                          f'({int(cov * 100)}% of its words, at {again[0]["t0"]}s, after {m["t0"]}s)',
                "evidence_ms": [int(round(again[0]["t0"] * 1000)), int(round(again[0]["t1"] * 1000))],
                "evidence": {"source": "asr", "basis": "measured"}})
    return issues

# ------------------------------------------------------------------ scoring --
SEVERITY_WEIGHT = {"high": 0.35, "medium": 0.15, "low": 0.05}

# Issue code -> score category it damages.
CATEGORY = {
    "DIALOGUE_CUTOFF": "dialogue", "DIALOGUE_MISSING": "dialogue",
    "DIALOGUE_PARTIAL": "dialogue", "DIALOGUE_TIGHT_TAIL": "dialogue",
    "UNSCRIPTED_SPEECH": "dialogue", "EXTRA_SPEECH": "dialogue",
    "DIALOGUE_ORDER": "dialogue",
    "DIALOGUE_ECHO": "dialogue", "DIALOGUE_REPEAT": "dialogue", "WRONG_SPEAKER": "dialogue",
    "SPEAKER_SUSPECT": "dialogue",
    "SILENT_TAKE": "audio", "CLIPPING": "audio", "LONG_SILENCE": "audio",
    "MISSING_CHARACTER": "continuity", "EXTRA_CHARACTER": "continuity",
    "DUPLICATE_CHARACTER": "continuity", "WRONG_INTERACTION": "continuity",
    "WRONG_ENVIRONMENT": "continuity", "WRONG_TIME_OF_DAY": "continuity",
    "IDENTITY_DRIFT": "continuity", "WARDROBE_MISMATCH": "continuity",
    "REPEATED_ACTION": "continuity", "GEOGRAPHY_BREAK": "continuity",
    "PROP_MISMATCH": "continuity", "SHEET_CUTAWAY": "continuity",
    "ACTION_FLAT": "action",
    "ACTION_MISMATCH": "action", "COVERAGE_MISSING": "action",
    "CAMERA_MISMATCH": "camera",
    "VISUAL_ARTIFACT": "quality", "FROZEN_FRAMES": "quality",
    "BLACK_FRAMES": "quality", "TEXT_GIBBERISH": "quality",
    "STRAY_SPEECH": "dialogue", "UNREQUESTED_MUSIC": "audio",
}

# ADVISORY codes REPORT and do nothing else: they never lower a score, so they
# can never move a verdict, trigger a correction or tip `_activate_if_better`.
# Both are measurements nobody has calibrated on labelled takes yet —
#   STRAY_SPEECH       words outside every scripted line, below the floors that
#                      make them EXTRA_SPEECH / UNSCRIPTED_SPEECH (reviewer/
#                      babble.py); carries the babble gate's dip windows.
#   UNREQUESTED_MUSIC  a tonal, moving bed on a block whose plan asked for no
#                      music (reviewer/music_bed.py).
# Promoting one to a scored code is a decision to take on measurements.
ADVISORY_CODES = {"STRAY_SPEECH", "UNREQUESTED_MUSIC"}

# Words outside every scripted line before EXTRA_SPEECH is a defect.
EXTRA_SPEECH_WORDS = 6
# ...and heard words in a DIALOGUE-FREE block past which it is UNSCRIPTED_SPEECH
# ("more than" this many — the bar that keeps a grunt the ASR spelled as a word
# from reading as speech in an action block).
UNSCRIPTED_SPEECH_WORDS = 6
# A word whose midpoint lies within a matched line's span plus this much either
# side belongs to that line; anything further out is outside every line. The
# episode take audit and the babble gate count strays by the same rule.
STRAY_PAD_S = 0.4

# A laugh is a vocal event, not speech, and whisper writes one as words: Undertow b135 ("Mira throws her head
# back against the wall and laughs") came back as "Ha ha ha ha ha ha First time for everything Ha ha ha ha ha" —
# the line complete, 10 "ha"s around it, EXTRA_SPEECH high, and a correction queued on a correct take. Only
# whole-token laughs (ha, hah, haha…, hehe…, heh, hoho…) are exempt; "he" is a pronoun and still counts.
_LAUGH = re.compile(r"(?:ha)+h?|he(?:he)+h?|heh|(?:ho){2,}")


def _is_laugh(word):
    return bool(_LAUGH.fullmatch(re.sub(r"[^a-z]", "", str(word or "").lower())))

HARD_CODES = {"DIALOGUE_CUTOFF", "DIALOGUE_MISSING", "MISSING_CHARACTER", "EXTRA_SPEECH",
              "WRONG_ENVIRONMENT", "WRONG_TIME_OF_DAY", "SILENT_TAKE",
              "BLACK_FRAMES", "FROZEN_FRAMES", "DUPLICATE_CHARACTER",
              "DIALOGUE_ECHO", "WRONG_SPEAKER"}


# A hard code the judge left no directive for still gets a corrective
# sentence — a retake should never re-roll blind against a known defect.
RETAKE_DIRECTIVES = {
    "WRONG_ENVIRONMENT": "Every shot takes place inside the declared "
                         "environment — no plain backdrop, no other location.",
    "WRONG_TIME_OF_DAY": "The stated time of day holds for the entire segment; "
                         "the light never changes.",
    "MISSING_CHARACTER": "Every character named in the shots is visibly on "
                         "screen in those shots.",
    "DUPLICATE_CHARACTER": "Each character appears at most once in any frame; "
                           "nobody is doubled or mirrored.",
    "IDENTITY_DRIFT": "Each character's face, hair and outfit stay exactly as "
                      "defined from the first frame to the last.",
    "DIALOGUE_ECHO": "No words spoken in the preceding segment are spoken in "
                     "this one.",
    "WRONG_SPEAKER": "Each line is delivered by exactly the character named "
                     "for it, their mouth visibly forming the words — except "
                     "a line marked `offscreen`, which is deliberate "
                     "voice-over: its speaker plays out of frame and NO "
                     "on-screen mouth forms those words.",
    "PROP_MISMATCH": "No weapon, shield or device beyond those named in the "
                     "description appears in any shot.",
}


def retake_directives(hard):
    """The retake's director's note: the judge's own per-issue `directive`
    first, the deterministic phrase for its code as the fallback — deduped,
    capped to what a prompt can carry."""
    out = []
    for i in hard:
        d = (i.get("directive") or "").strip() or RETAKE_DIRECTIVES.get(i.get("code"))
        if d and d not in out:
            out.append(d)
    return " ".join(out[:3])[:500]


def score(issues):
    """Issues -> per-category scores in [0,1] plus an overall."""
    cats = {"dialogue": 1.0, "audio": 1.0, "continuity": 1.0, "action": 1.0,
            "camera": 1.0, "quality": 1.0}
    for i in issues:
        if i.get("code") in ADVISORY_CODES:
            continue
        cat = CATEGORY.get(i.get("code"), "quality")
        cats[cat] = max(0.0, cats[cat] - SEVERITY_WEIGHT.get(i.get("severity"), 0.1))
    cats["overall"] = round(sum(cats.values()) / len(cats), 3)
    return {k: round(v, 3) for k, v in cats.items()}


def verdict(issues, scores):
    """keep / patch / retake, plus why. Patch when damage is local (a single
    ranged issue with a usable remainder); retake on hard failures; keep
    otherwise — low-severity notes ride along as polish items."""
    hard = [i for i in issues if i.get("code") in HARD_CODES]
    if hard:
        ranged = [i for i in hard if i.get("range_ms")]
        if ranged and len(hard) == len(ranged) and scores.get("overall", 0) > 0.6:
            return "patch", hard
        return "retake", hard
    if scores.get("overall", 1) < 0.55:
        # the retake's reasons are what scored it down, never an advisory note
        return "retake", [i for i in issues if i.get("code") not in ADVISORY_CODES]
    return "keep", []
