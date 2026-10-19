"""A contract check on the exact text sent to H3, run before the GPU does
(research/maestro2/director-prompting.md A5).

Every defect class the Undertow review measured compiles into text a string check
can see, and until this nothing looked at the compiled prompt before it was sent:
the reviewer only sees the finished take, minutes of GPU time later. Maestro checks
every H3 payload the same way (`validate_h3_prompt_contract`), against the IMMUTABLE
SOURCE (the beats), with word fingerprints rather than string equality.

REPORT-ONLY by default. `validate` returns sentences naming problems; the master pass
logs them and stores them on `compiled_prompt.contract`. It never repairs text: the
compiler is deterministic, so a finding is a compiler bug, and patching the text here
would hide it.

THE GATE is the rollout's second step, opt-in per block (`contract_gate`) until two
episodes report no false positives: `findings` tags each sentence with its check
number, and `gate` keeps the structural subset that cannot be a matter of taste
(`GATED`: 1, 2, 3, 5, 7, 10, 16). A block that opts in fails before resolve when the
compiler's own text breaks one of them — the retake note appended after it is a
person's words and stays report-only.

Pure and stdlib-only (plus two pure modules of this tree), so the desktop runner can
import it.
"""
import math
import re

import h3_prompt
import storyplan
import vocal_events as VE

REF = ("subject_definitions", "summary", "retention_analysis", "detailed_description",
       "overall_soundscape", "non_diegetic_music")
BASE = ("integrated_multimodal_description", "overall_soundscape", "non_diegetic_music")
TASKS = (r"(?:reference generation|video editing|video continuation|keyframe completion|"
         r"audio reuse|audio reference)")
VIS = ("fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference")
AUD = ("fully_copy", "partially_copy", "reference", "weak_reference")
BOOKKEEPING = re.compile(r"\b(?:segment|generation window|context window|block\s+\d+|take\s+\d+|"
                         r"Director's adjustment)\b", re.I)
_LABEL = re.compile(r"(?m)^(summary|[a-z]+(?:_[a-z]+)+):")   # the vendor labels are snake_case, bar one
_SHOT = re.compile(r"(?m)^\[Shot (\d+)\](?: At (\d\d):(\d\d)\.(\d{3}))?")
_REF = re.compile(r"<(Picture|Audio|Video) (\d+)>")
_D = re.compile(r"<d>(.*?)</d>", re.S)
_CANON_D = re.compile(r"<d>\[[A-Za-z][A-Za-z -]*\] \S.*?</d>", re.S)
_C1 = re.compile(r"[\x80-\x9f]")
_WORD = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")
_LEX = re.compile(r"\w+|[^\w\s]")
_SENT = re.compile(r"(?<=[.!?])\s+|\n")
# The fl2va checkpoint's modes, whose own format is the three-field base form led
# by an alignment line where frames are supplied (h3_official_base_modes.md §2.1).
FL2VA_MODES = ("t2v", "i2v", "flf")
_FLF_LINE = re.compile(r"How the reference pictures align with the target video — Picture 1 "
                       r"\(from Shot (\d+)\) aligns with the 0\.00-second mark of the target "
                       r"video; Picture 2 \(from Shot (\d+)\) aligns with the (\d+\.\d\d)-second "
                       r"mark of the target video\.")
# The structural checks, which cannot be a matter of taste (the spec's rollout,
# step 2). What a block that opts into the gate is held to.
GATED = frozenset({1, 2, 3, 5, 7, 10, 16})


def _words(text):
    return _WORD.findall(VE.strip_events(text or "").casefold().replace("’", "'"))


def token_estimate(text):
    """The prompt's size, heuristically: ceil(1.25 x lexical tokens) + 8, where a
    lexical token is a word or a punctuation mark (director-prompting.md A12).
    Recorded on every compile so review scores can later be read against it.
    Never a gate: whether length hurts H3 is unmeasured."""
    return math.ceil(1.25 * len(_LEX.findall(text or ""))) + 8


def split_fields(text):
    """{label: value} for the known layout, plus the labels in the order they
    appear (so order and duplicates can be judged)."""
    hits = [(m.group(1), m.start(), m.end()) for m in _LABEL.finditer(text or "")]
    out, order = {}, []
    for i, (lab, _s, e) in enumerate(hits):
        end = hits[i + 1][1] if i + 1 < len(hits) else len(text)
        order.append(lab)
        out.setdefault(lab, text[e:end].strip())
    return out, order


def findings(text, *, mode=None, lines=(), staged=None, render_ms=None, locked=False,
             locked_kind="music", music_ok=False, story_text=""):
    """Problems with `text`, the exact string handed to the H3 conditioning node,
    as (check number, sentence) pairs in the spec's numbering.

    mode       the block's render mode; decides which first line is right (check 2)
    lines      [(speaker, line), ...] from the beats, in compile order
    staged     {"Picture": n, "Audio": n, "Video": n} actually handed to the graph
    render_ms  the render's full length (shot stamps must fall inside it)
    locked     the block's audio is locked (a music-video master or the dialogue spine)
    music_ok   an explicit per-block cue, or a locked music master
    story_text the storyboard's own beat/camera/sound text (bookkeeping set difference)
    """
    e = []

    def add(n, sentence):
        e.append((n, sentence))

    text = text or ""
    staged = staged or {}
    fields, order = split_fields(text)
    # A prompt is reference-mode when it carries any label only that form has,
    # wherever it starts — so a six-section envelope with a line glued in front
    # (what a default patch sends) is judged as what it is.
    ref = any(lab in order for lab in REF[:4])
    want = REF if ref else BASE
    first = _LABEL.search(text)
    head = text[:first.start()] if first else text

    # 1. fields: each exactly once, in order, nothing foreign
    for f in want:
        n = order.count(f)
        if n != 1:
            add(1, f"field '{f}' appears {n} times (expected once)")
    foreign = [f for f in dict.fromkeys(order) if f not in want]
    if foreign:
        add(1, f"unexpected field label(s): {', '.join(foreign)}")
    if [f for f in order if f in want] != [f for f in want if f in order]:
        add(1, "fields are out of order: " + ", ".join(order))

    visual = fields.get("detailed_description" if ref else "integrated_multimodal_description", "")
    shots = [(int(m.group(1)), m) for m in _SHOT.finditer(visual)]

    # 2. the first line: the vendor's alignment instruction where an fl2va block was
    # handed frames — then exactly one blank line — and nothing before the first
    # field otherwise (reference mode, t2v)
    lead = head.strip()
    if ref:
        if lead:
            add(2, f"a reference-mode prompt carries text before its first field: '{lead[:60]}'")
        if mode in FL2VA_MODES:
            # 18 (ours). The A4 defect itself, and report-only: the gate of an fl2va
            # block is the base_envelope arm, and its other findings follow from this.
            add(18, f"this {mode} block is compiled to the reference-mode envelope, which the "
                    f"fl2va checkpoint was not trained to read (the base_envelope prompt arm, A4)")
    else:
        flf = _FLF_LINE.fullmatch(lead)
        if lead and head != lead + "\n\n":
            add(2, "the alignment line must be the first line, followed by exactly one blank line")
        if mode == "i2v" and lead != h3_prompt.I2V_ALIGNMENT:
            add(2, "an i2v prompt does not open with the vendor's I2VA line: "
                   f"'{h3_prompt.I2V_ALIGNMENT[:60]}…'")
        elif mode == "flf" and not flf:
            add(2, "an flf prompt does not open with the vendor's FL2VA alignment line")
        elif mode == "t2v" and lead:
            add(2, f"a t2v prompt carries text before its first field: '{lead[:60]}'")
        elif mode is None and lead and not flf and lead != h3_prompt.I2V_ALIGNMENT:
            add(2, f"text before the first field is not a vendor alignment line: '{lead[:60]}'")
        if flf:
            if flf.group(1) != "1":
                add(2, f"the FL2VA line puts Picture 1 on Shot {flf.group(1)}; it opens Shot 1")
            if shots and int(flf.group(2)) != shots[-1][0]:
                add(2, f"the FL2VA line lands Picture 2 on Shot {flf.group(2)}, but the final "
                       f"shot is [Shot {shots[-1][0]}]")
            if render_ms and flf.group(3) != f"{render_ms / 1000:.2f}":
                add(2, f"the FL2VA line puts Picture 2 at {flf.group(3)} s, but the render is "
                       f"{render_ms / 1000:.2f} s")

    # 3. shot headers: [Shot 1] untimestamped, 1..n consecutive, stamps strictly increasing and inside the render
    nums = [n for n, _m in shots]
    if nums and nums != list(range(1, len(nums) + 1)):
        add(3, f"shots are not numbered 1..{len(nums)} in order: {nums}")
    last = -1
    for n, m in shots:
        if n == 1 and m.group(2):
            add(3, "[Shot 1] carries a timestamp; the first shot is untimestamped")
        if n > 1:
            if not m.group(2):
                add(3, f"[Shot {n}] has no 'At MM:SS.mmm' timestamp")
                continue
            ms = (int(m.group(2)) * 60 + int(m.group(3))) * 1000 + int(m.group(4))
            if ms <= last:
                add(3, f"[Shot {n}] timestamp {ms} ms does not follow the previous one")
            if render_ms and ms >= render_ms:
                add(3, f"[Shot {n}] starts at {ms} ms, past the {render_ms} ms render")
            last = ms

    # 4. r2v summary opens on the vendor task tag
    if ref and not re.match(rf"\[{TASKS}(?: \+ {TASKS})*\] ", fields.get("summary", "")):
        add(4, "summary does not open with a vendor task tag such as '[reference generation] '")

    # 5. every cited <Picture/Audio/Video N> is staged; every staged one is defined
    cited = {(k, int(n)) for k, n in _REF.findall(text)}
    for kind, n in sorted(cited):
        if n > int(staged.get(kind, 0)):
            add(5, f"<{kind} {n}> is cited but only {int(staged.get(kind, 0))} {kind.lower()}(s) are staged")
    if ref:
        defined = {(k, int(n)) for k, n in _REF.findall(fields.get("subject_definitions", ""))}
        for kind in ("Picture", "Audio", "Video"):
            for n in range(1, int(staged.get(kind, 0)) + 1):
                if (kind, n) not in defined:
                    add(5, f"<{kind} {n}> is staged but never defined in subject_definitions")

    # 6. retention markers for what is staged
    if ref:
        ret = fields.get("retention_analysis", "")
        if int(staged.get("Picture", 0)) and not any(v in ret for v in VIS):
            add(6, "pictures are staged but retention_analysis carries no visual retention marker")
        if int(staged.get("Audio", 0)) and not locked and not any(a in ret for a in AUD):
            add(6, "audio is staged but retention_analysis carries no audio retention marker")

    lyric = locked and locked_kind == "music"
    tags = _D.findall(text)

    # 7. dialogue: balanced, canonical, the beats' lines in order, each labelled with its (Sx)
    if text.count("<d>") != text.count("</d>"):
        add(7, f"<d> tags are unbalanced ({text.count('<d>')} open, {text.count('</d>')} close)")
    for m in _D.finditer(text):
        if not _CANON_D.fullmatch(m.group(0)):
            add(7, f"non-canonical dialogue tag: {m.group(0)[:60]}")
        if not re.search(r"\(S\d+\)", text[max(0, m.start() - 200):m.start()]):
            add(7, f"no (Sx) speaker label before: {m.group(0)[:60]}")
    if not lyric:
        want_fp = [_words(t) for _s, t in lines if _words(t)]
        got_fp = [_words(re.sub(r"^\[[^\]]*\]\s*", "", t)) for t in tags]
        if want_fp != got_fp:
            add(7, f"dialogue does not match the beats: {len(want_fp)} line(s) planned, "
                   f"{len(got_fp)} tagged, or their words differ")

    # 8. silence: a block with no lines closes the speech channel (unless its audio is locked)
    no_speech = h3_prompt._NO_SPEECH
    only_lines = h3_prompt._ONLY_THE_LINES
    if not lines and not locked and no_speech not in text:
        add(8, "a block with no lines does not state that no one speaks")

    # 9. bookkeeping words the storyboard itself does not use
    own = (story_text or "").casefold()
    for m in BOOKKEEPING.finditer(text):
        if m.group(0).casefold() not in own:
            add(9, f"pipeline vocabulary in the prompt: '{m.group(0)}'")
            break

    # 10. a planned line's words outside its <d> tag (4-word windows). The per-line
    # recording's own definition quotes its line on purpose (A2 Change 4 is an A/B arm),
    # so that one sentence shape is exempt; anything else is a second, speakable copy.
    if not lyric:
        outside = _D.sub(" ", text)
        outside = re.sub(r"(?m)^<Audio \d+> is .*$", " ", outside)
        flat = " ".join(_words(outside))
        for _s, t in lines:
            w = _words(t)
            for i in range(0, max(0, len(w) - 3)):
                win = " ".join(w[i:i + 4])
                if f" {win} " in f" {flat} ":
                    add(10, f"a planned line is quoted outside its <d> tag: '{win}'")
                    break

    # 11. music: N/A unless a cue was asked for
    music = fields.get("non_diegetic_music", "").strip()
    if not music_ok and music and music != "N/A":
        add(11, f"non_diegetic_music is not N/A: '{music[:60]}'")

    # 14. C1 control characters
    if _C1.search(text):
        add(14, "the prompt carries C1 control characters")

    # 15. speech verbs outside a line: anywhere in a line-free block; in a speaking
    # block, only in the continuation or closing sentences, where they carry
    # speech into a moment that has none
    if not lyric:
        scan = text.replace(no_speech, " ").replace(only_lines, " ")
        if lines:
            scan = " ".join(s for s in _SENT.split(scan)
                            if s.startswith(("The preceding clip ended as", "The final shot holds")))
        else:
            scan = _D.sub(" ", scan)
        m = storyplan._SPEECH_VERB.search(scan)
        if m:
            i = m.start()
            add(15, f"a speech verb outside any line: ...{scan[max(0, i - 50):i + 30].strip()}...")

    # 16. one numbering: the <Subject N> a line is attached to is defined as that line's speaker
    if ref and not lyric:
        defs = {int(n): name.strip() for n, name in re.findall(
            r"(?m)^<Subject (\d+)> is ([^,:\n]+?)(?:, shown in|:|,)", fields.get("subject_definitions", ""))}
        for (spk, _t), m in zip([ln for ln in lines if _words(ln[1])], _D.finditer(text)):
            head_ = text[max(0, m.start() - 200):m.start()]
            subs = re.findall(r"<Subject (\d+)>", head_.split("\n")[-1])
            if subs and spk:
                n = int(subs[-1])
                base = spk.split(" — ")[0].strip()
                if n in defs and not defs[n].startswith(base):
                    add(16, f"the line of {base} is attached to <Subject {n}>, which is defined as {defs[n]}")

    # 17. the base form defines no subjects, so its cast close names the people:
    # "the defined subjects" there points at nothing (A4)
    if not ref and "defined subjects" in text:
        add(17, "a base-form prompt refers to 'the defined subjects', which it never defines")

    seen, out = set(), []
    for n, s in e:
        if s not in seen:
            seen.add(s)
            out.append((n, s))
    return out


def validate(text, **kw):
    """`findings` as sentences — what the block panel and the job log show."""
    return [s for _n, s in findings(text, **kw)]


def gate(found):
    """The gated subset of `findings(...)`, as sentences: what fails a block that
    opted into the gate, before resolve.

    An fl2va block compiled to the six reference-mode sections (check 18) is
    exempt as a whole: that shape is the A4 defect, every other structural
    finding on it follows from the shape (a supplied frame is not a defined
    <Picture N>), and its remedy is the base_envelope arm rather than a failed
    job."""
    found = list(found or [])
    if any(n == 18 for n, _s in found):
        return []
    return [s for n, s in found if n in GATED]
