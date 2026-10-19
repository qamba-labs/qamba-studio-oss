"""The contract an H3 prompt REWRITE must satisfy, checked in code: the pod's
twin of director/enhance_contract.js (research/maestro2/director-prompting.md A11).

`llm.enhance_prompt` runs the browser's rewrite turns for the local model. It
repairs what is deterministic, checks, retries once with the problems named, and
if the second answer still fails returns the USER'S OWN PROMPT with a warning. It
never builds a synthetic prompt: text the studio writes into a description is
text H3 may speak.

Parity with the JS module is pinned by running both over one fixture file,
director/__fixtures__/enhance_contract.json (tests/test_enhance_contract.py and
director/enhance_contract.test.mjs). The OUTPUT CONTRACT block itself is built
by the browser and arrives inside the system prompt, so it has no twin here; nor
does the music repair, which the browser applies to every answer.

Pure and stdlib-only (plus storyplan), so the desktop runner can import it.
"""
import math
import re
import unicodedata

import storyplan

REF_FIELDS = ("subject_definitions", "summary", "retention_analysis",
              "detailed_description", "overall_soundscape", "non_diegetic_music")
BASE_FIELDS = ("integrated_multimodal_description", "overall_soundscape", "non_diegetic_music")
_DESCRIPTION = {"detailed_description", "integrated_multimodal_description"}

_LABEL = re.compile(r"^[ \t]*([a-z]+(?:_[a-z]+)+|summary)[ \t]*:", re.M)
_TAG = re.compile(r"<d>(.*?)</d>", re.S | re.I)
_QUOTE = re.compile(r'"([^"\n]{1,500})"|“([^”\n]{1,500})”')
_SX = re.compile(r"\(S\d+(?:\s*,\s*S\d+)*\)")
_SHOT = re.compile(r"\[Shot (\d+)\](?:\s+At\s+(?:(\d\d):)?(\d\d):(\d\d)\.(\d{3}))?")

_VERBS = ("say|says|said|saying|ask|asks|asked|asking|reply|replies|replied|replying|"
          "answer|answers|answered|whisper|whispers|whispered|whispering|shout|shouts|shouted|"
          "shouting|yell|yells|yelled|yelling|scream|screams|screamed|mutter|mutters|muttered|"
          "murmur|murmurs|murmured|exclaim|exclaims|exclaimed|tell|tells|told|speak|speaks|spoke|"
          "cry|cries|cried|call out|calls out|called out|snap|snaps|snapped|insist|insists|insisted|"
          "announce|announces|announced|declare|declares|declared|warn|warns|warned|plead|pleads|"
          "pleaded|beg|begs|begged|sigh|sighs|sighed|laugh|laughs|laughed|growl|growls|growled|"
          "hiss|hisses|hissed|explain|explains|explained|repeat|repeats|repeated|retort|retorts|"
          "retorted|demand|demands|demanded")
_SPEECH = re.compile(rf"\b(?:{_VERBS})\b", re.I)
_NAME_FIRST = re.compile(
    rf"^\s*[,.!?]?\s*([A-Za-z][A-Za-z0-9_'’-]*(?:\s+[A-Za-z][A-Za-z0-9_'’-]*){{0,3}}?)\s+(?:[a-z]+ly\s+)?(?:{_VERBS})\b",
    re.I)
_VERB_FIRST = re.compile(rf"^\s*[,.!?]?\s*(?:[a-z]+ly\s+)?(?:{_VERBS})\s+([A-Za-z][A-Za-z0-9_'’-]*)", re.I)
_OWNER_WORDS = {"he", "she", "they", "i", "we", "you", "the", "a", "an", "his", "her", "their"}
_WRITTEN_NOUN = ("signs?|banners?|labels?|captions?|subtitles?|screens?|monitors?|displays?|"
                 "posters?|billboards?|placards?|headlines?|logos?|shirts?|notes?|letters?|pages?|cards?|"
                 "plaques?|stickers?|graffiti|tattoos?|text|messages?|readouts?|marquees?|doors?|walls?|"
                 "boards?|chalkboards?|whiteboards?|books?|covers?|packets?|boxes|box|bottles?|jars?|tags?")
_WRITTEN = re.compile(rf"\b(?:{_WRITTEN_NOUN})\b[^.!?\n]{{0,80}}\b(?:reads?|reading|shows?|showing|"
                      r"displays?|displaying|says?|saying|said|spells?|spelling|printed|written|marked|bears?|"
                      r"bearing|with the words?|with the text)\s*[:,-]?\s*$", re.I)
_WRITTEN_OWNER = re.compile(rf"\b(?:{_WRITTEN_NOUN})\b", re.I)
_COORD = re.compile(r"\b(?:and|then|while|as|before|after)\b", re.I)
_NAMING = re.compile(r"\b(?:titled|entitled|called|named|captioned|labell?ed)\s*[:,-]?\s*$", re.I)
_LABEL_CUE = re.compile(r"\b(?:dialogue|line|lines|voice-?over|v\.o\.)\s*:\s*$", re.I)
_SPEAKER_TAG = re.compile(r"(?:\(S\d+(?:\s*,\s*S\d+)*\)|<Subject\s+\d+>)\s*[:,]?\s*$", re.I)

_SILENCE = (
    re.compile(r"\b(?:no|without)\s+(?:any\s+)?(?:spoken\s+)?(?:dialogue|dialog|speech|speaking|talking|"
               r"voices?|spoken\s+lines?)\b", re.I),
    re.compile(r"\b(?:no[ -]?one|nobody)\s+(?:ever\s+)?(?:speaks|talks|says\s+(?:anything|a\s+word))\b", re.I),
    re.compile(r"\b(?:silent|wordless|dialogue[- ]free)\s+(?:scene|shot|clip|film|video|sequence|moment)\b", re.I),
    re.compile(r"\b(?:entirely|completely|totally)\s+(?:silent|wordless)\b", re.I),
)


def words(text):
    """Casefolded word list; bracketed and parenthesised asides ([English],
    (sighs)) are not words of the line. Punctuation is ignored."""
    s = unicodedata.normalize("NFC", str(text or ""))
    s = re.sub(r"[‘’ʼ]", "'", s)
    s = re.sub(r"\([^)]*\)", " ", s)
    s = re.sub(r"\[[^\]]*\]", " ", s)
    return re.findall(r"[^\W_]+(?:'[^\W_]+)*", s.lower())


def _key(text):
    return " ".join(words(text))


def _clip(text, n=60):
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return f"{s[:n].rstrip()}…" if len(s) > n else s


def _sec(ms):
    """Seconds to one decimal, in integers so both languages round alike."""
    t = math.floor(ms / 100 + 0.5)
    return f"{t // 10}.{t % 10}"


def field_positions(text):
    """[(position, label, end of label)] for every envelope label, in order."""
    return [(m.start(), m.group(1), m.end()) for m in _LABEL.finditer(str(text or ""))]


def _owner_ok(phrase):
    first = phrase.split()[0]
    if _WRITTEN_OWNER.search(phrase):
        return False
    return first[:1].isascii() and first[:1].isupper() or first.lower() in _OWNER_WORDS


def _is_spoken_quote(src, start, end, fields):
    label = None
    for pos, name, _e in fields:
        if pos < start:
            label = name
        else:
            break
    if label and label not in _DESCRIPTION:
        return False
    before = re.split(r'["“”]|</d>', src[max(0, start - 200):start], flags=re.I)[-1]
    clause = re.split(r"[.!?;\n]", before)[-1]
    if _NAMING.search(clause):
        return False
    written = _WRITTEN.search(clause)
    if written and not _COORD.search(written.group(0)):
        return False
    if _SPEECH.search(clause) or _LABEL_CUE.search(clause) or _SPEAKER_TAG.search(before):
        return True
    after = src[end:end + 120]
    nf = _NAME_FIRST.match(after)
    if nf and _owner_ok(nf.group(1)):
        return True
    vf = _VERB_FIRST.match(after)
    return bool(vf and _owner_ok(vf.group(1)))


def source_lines(text):
    """The spoken lines a prompt carries, in order: every <d> tag, and every
    quotation a speech cue attributes to someone."""
    src = str(text or "")
    tagged, out = [], []
    for m in _TAG.finditer(src):
        tagged.append((m.start(), m.end()))
        line = re.sub(r"^\s*\[[^\]\n]*\]\s*", "", m.group(1)).strip()
        if words(line):
            out.append((m.start(), line))
    fields = field_positions(src)
    for m in _QUOTE.finditer(src):
        s = m.start()
        if any(a <= s < b for a, b in tagged):
            continue
        # `"Fine," she says`: the comma belongs to the attribution, not the line
        line = re.sub(r"[,\s]+$", "", (m.group(1) if m.group(1) is not None else m.group(2) or "").strip())
        if not words(line):
            continue
        if _is_spoken_quote(src, s, m.end(), fields):
            out.append((s, line))
    return [line for _s, line in sorted(out, key=lambda x: x[0])]


def _quoted_keys(text):
    """Every quotation and tag in a prompt, attributed or not, as word keys."""
    src = str(text or "")
    out = {_key(m.group(1)) for m in _TAG.finditer(src)}
    out |= {_key(m.group(1) if m.group(1) is not None else m.group(2) or "") for m in _QUOTE.finditer(src)}
    out.discard("")
    return out


def asks_for_silence(text):
    s = _QUOTE.sub(" ", _TAG.sub(" ", str(text or "")))
    return any(r.search(s) for r in _SILENCE)


def max_dialogue_words(duration_ms):
    return math.floor(duration_ms / 1000 * 2.0 * 0.8)


def script_too_long(text, duration_ms):
    """The warning when the quoted lines cannot fit the clip, else None."""
    if not duration_ms:
        return None
    need = storyplan.dialogue_ms([{"line": ln} for ln in source_lines(text)])
    if need <= duration_ms:
        return None
    return f"These lines need about {_sec(need)} s; the clip is {_sec(duration_ms)} s."


def repair_h3_rewrite(text, output, *, alignment=None, **_):
    """The alignment line restored; quoted copies of the user's lines outside
    <d> tags replaced with "the line"."""
    out = str(output or "")
    if alignment:
        labels = field_positions(out)
        if labels:
            rest = out[labels[0][0]:].lstrip(" \t")
            out = str(alignment).strip() + "\n\n" + rest
    keys = {_key(ln) for ln in source_lines(text)}
    if not keys:
        return out
    parts, last = [], 0
    for m in _TAG.finditer(out):
        parts += [(False, out[last:m.start()]), (True, m.group(0))]
        last = m.end()
    parts.append((False, out[last:]))

    def swap(m):
        q = m.group(1) if m.group(1) is not None else m.group(2)
        return "the line" if _key(q) in keys else m.group(0)
    return "".join(s if tag else _QUOTE.sub(swap, s) for tag, s in parts)


def check_h3_rewrite(text, output, *, mode=None, alignment=None, writing=None, duration_ms=None):
    """What is wrong with an H3 rewrite (after repair), as sentences. Empty
    when it passes."""
    p = []
    out = str(output or "")
    creative = writing == "creative"
    want = REF_FIELDS if mode == "r2v" else BASE_FIELDS
    labels = field_positions(out)
    order = [name for _p, name, _e in labels]

    for f in want:
        n = order.count(f)
        if n != 1:
            p.append(f"field '{f}' appears {n} times (expected once)")
    foreign = list(dict.fromkeys(x for x in order if x not in want))
    if foreign:
        p.append(f"unexpected field label(s): {', '.join(foreign)}")
    seen = list(dict.fromkeys(x for x in order if x in want))
    if seen != [x for x in want if x in seen]:
        p.append(f"fields are out of order: {', '.join(order)}")
    for i, (_pos, name, end) in enumerate(labels):
        stop = labels[i + 1][0] if i + 1 < len(labels) else len(out)
        if name in want and not out[end:stop].strip():
            p.append(f"field '{name}' is empty")
    lead = out[:labels[0][0] if labels else len(out)].strip()
    if alignment:
        if " ".join(lead.split()) != " ".join(str(alignment).split()):
            p.append("the output does not open with the alignment line")
    elif lead:
        p.append(f"text before the first field: '{_clip(lead)}'")

    desc = next(f for f in want if f in _DESCRIPTION)
    di = next((i for i, lab in enumerate(labels) if lab[1] == desc), -1)
    if di >= 0:
        body = out[labels[di][2]:labels[di + 1][0] if di + 1 < len(labels) else len(out)]
        shots = list(_SHOT.finditer(body))
        if any(int(s.group(1)) != i + 1 for i, s in enumerate(shots)):
            p.append(f"shots are not numbered 1..{len(shots)} in order")
        last = -1
        for s in shots:
            n = int(s.group(1))
            stamped = s.group(3) is not None
            if n == 1:
                if stamped:
                    p.append("[Shot 1] carries a timestamp; the first shot is untimestamped")
                continue
            if not stamped:
                p.append(f"[Shot {n}] has no 'At MM:SS.mmm' timestamp")
                continue
            ms = (int(s.group(2) or 0) * 3600 + int(s.group(3)) * 60 + int(s.group(4))) * 1000 + int(s.group(5))
            if ms <= last:
                p.append(f"[Shot {n}] does not start after the shot before it")
            if duration_ms and ms >= duration_ms:
                p.append(f"[Shot {n}] starts at {_sec(ms)} s, past the {_sec(duration_ms)} s clip")
            last = ms

    opens = len(re.findall(r"<d>", out, re.I))
    closes = len(re.findall(r"</d>", out, re.I))
    if opens != closes:
        p.append(f"<d> tags are unbalanced ({opens} open, {closes} close)")
    tags = list(_TAG.finditer(out))
    for t in tags:
        if not re.match(r"\s*\[[^\]\n]+\]\s*\S", t.group(1)):
            p.append(f"a <d> tag has no [Language] marker: {_clip(t.group(0))}")
        if not _SX.search(out[max(0, t.start() - 120):t.start()]):
            p.append(f"no (Sx) speaker label before: {_clip(t.group(0))}")

    src = source_lines(text)
    want_keys = [_key(s) for s in src]
    got_keys = [_key(t.group(1)) for t in tags]
    quoted = _quoted_keys(text)
    silent = not src and asks_for_silence(text)
    if silent and tags:
        p.append(f"the prompt asks for no dialogue, but the rewrite adds {len(tags)} line(s)")
    elif not src and not creative:
        invented = [t for i, t in enumerate(tags) if got_keys[i] not in quoted]
        if invented:
            p.append(f"the rewrite adds dialogue the prompt did not ask for: {_clip(invented[0].group(0))}")
    elif src:
        missing = [s for i, s in enumerate(src) if want_keys[i] not in got_keys]
        for s in missing:
            p.append(f'a line is missing or reworded: "{_clip(s)}"')
        if not creative:
            extra = [t for i, t in enumerate(tags) if got_keys[i] not in want_keys and got_keys[i] not in quoted]
            for t in extra:
                p.append(f"a line nobody wrote was added: {_clip(t.group(0))}")
            known = [k for k in got_keys if k in want_keys]
            if not missing and known != want_keys:
                p.append("the spoken lines are out of order or repeated")
        elif not missing:
            i = 0
            for g in got_keys:
                if i < len(want_keys) and g == want_keys[i]:
                    i += 1
            if i != len(want_keys):
                p.append("the quoted lines are out of order")
    if creative and duration_ms and tags:
        top = max_dialogue_words(duration_ms)
        total = sum(len(words(t.group(1))) for t in tags)
        if total > top:
            p.append(f"the rewrite speaks {total} words; no more than {top} fit in {_sec(duration_ms)} s")

    outside = f" {' '.join(words(_TAG.sub(' ', out)))} "
    for s in src:
        w = words(s)
        if len(w) >= 3 and f" {' '.join(w)} " in outside:
            p.append(f'the line "{_clip(s)}" also appears outside its <d> tag')
    return list(dict.fromkeys(p))


def retry_note(problems):
    return (f"\n\nYour previous answer was rejected: {'; '.join(problems)}. "
            "Return the complete prompt again, following the OUTPUT CONTRACT exactly.")


def fallback_warning(problems):
    shown = "; ".join(problems[:3])
    more = f"; +{len(problems) - 3} more" if len(problems) > 3 else ""
    return f"The rewrite failed its checks ({shown}{more}); your prompt is unchanged."
