"""The Director's copyable-prompt check on the QUEUED transport (COSTU-20/28).

Python twin of director/promptDraft.js. The browser runs that check on every
turn it answers itself (a local model, a key of the user's own, Studio Cloud
chat); a turn queued to the pod used to skip it, so a draft that dropped a
requested line, invented a frame rate or ignored H3's native fields arrived
unchecked on exactly the transport a member without a key uses. Both twins
answer the same cases in director/promptDraft.cases.json.

The guide facts this needs (does the family have an exact vendor guide, what
is its writing budget) are computed by the browser's `guideFor` and travel on
the job as `prompt_contract`, so there is no third copy of the guide table.
Stdlib only.
"""
import math
import re

_DURATION_NOTE = re.compile(r"duration\s*note\b", re.I)
_MUSIC_REQUEST = re.compile(r"\b(?:music|musical|song|songs|score|soundtrack|orchestra|"
                            r"orchestral|instrumental|melody|melodies)\b", re.I)


def requests_music(text):
    """prompt_guides.requestsMusic: did the user's own words ask for music?"""
    return bool(_MUSIC_REQUEST.search(str(text or "")))


def draft_parts(text):
    body = re.split(r"\n\s*(?:#{1,6}\s*)?(?:brief\s+)?duration\s*note\b",
                    str(text).replace("**", ""), maxsplit=1, flags=re.I)[0]
    heads = list(re.finditer(r"(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:prompt|pass|clip)\s*\d+\b[^\n]*",
                             body, re.I))
    if len(heads) > 1:
        return [body[m.start():(heads[i + 1].start() if i + 1 < len(heads) else len(body))]
                for i, m in enumerate(heads)]
    return [body]


def _time(s):
    if ":" in s:
        total = 0
        for part in s.split(":"):
            total = total * 60 + int(part)
        return total
    return int(s)


def prompt_draft_issues(text, source, contract):
    """Problems with a copyable video-prompt draft, or [] when the turn is not
    one (no exact guide, no prompt asked for, ordinary conversation)."""
    contract = contract or {}
    source = str(source or "")
    text = str(text or "")
    family = contract.get("family")
    words = int(contract.get("words") or 0)
    if not contract.get("exact") or not re.search(r"\bprompt\b", source, re.I):
        return []
    if not _DURATION_NOTE.search(text):
        return (["Return the copyable prompt and the requested brief Duration note."]
                if _DURATION_NOTE.search(source) else [])
    issues = []

    def add(msg):
        if msg not in issues:
            issues.append(msg)
    parts = draft_parts(text)
    all_drafts = "\n".join(parts)
    for m in re.finditer(r"\b(?:saying|says|say)\s*[“\"]([^”\"]+)[”\"]", source, re.I):
        line = re.sub(r"[.!?]+$", "", m.group(1))
        if line not in all_drafts:
            add(f"Preserve the requested spoken words: {line}")
        elif all_drafts.count(line) > source.count(line):
            add("Write each requested spoken take once; do not duplicate it in shared audio instructions.")
    for draft in parts:
        count = len(re.findall(r"\S+", draft))
        if (words and not re.search(r"\b\d+\s*(?:[-–]\s*\d+\s*)?words?\b", source, re.I)
                and count > math.ceil(words * 1.2)):
            add(f"This pass has {count} words; trim toward {words} words (writing target, not an API limit).")
        quality = r"\b(?:4k|8k|\d+\s*fps)\b"
        if not re.search(quality, source, re.I) and re.search(quality, draft, re.I):
            add("Remove invented output resolution or frame-rate settings.")
        if family == "minimax-h3":
            if (not re.search(r"integrated[_ ]multimodal[_ ]description\s*:", draft, re.I)
                    or not re.search(r"overall[_ ]soundscape\s*:", draft, re.I)
                    or not re.search(r"non[_ ]diegetic[_ ]music\s*:", draft, re.I)
                    or not re.search(r"\[Shot\s+\d+\]", draft, re.I)):
                add("Use H3’s three native fields and [Shot N] tags.")
            if (re.search(r"\b(?:saying|says|dialogue)\b", source, re.I)
                    and (not re.search(r"\(S\d+\)", draft)
                         or not re.search(r"<d>\[[^\]]+\][\s\S]*?</d>", draft))):
                add("Use an (S1) speaker and <d>[Language] dialogue</d> tags.")
            if (not requests_music(source)
                    and not re.search(r"non[_ ]diegetic[_ ]music\s*:\s*(?:N/A|None)\b", draft, re.I)):
                add("Use non_diegetic_music: N/A; the user requested no music.")
        if family == "wan3":
            for m in re.finditer(r"[\[(](\d+(?::\d{2})?)s?\s*[-–]\s*(\d+(?::\d{2})?)s?[\])]", draft):
                seconds = _time(m.group(2)) - _time(m.group(1))
                if seconds < 2 or seconds > 5:
                    add("Use the guide-recommended 2–5 second shot segments, preserving the "
                        "requested total duration.")
        if (family == "gemini-omni"
                and re.search(r"(?:single|one) continuous (?:shot|take)|no (?:scene )?cuts", source, re.I)
                and (not re.search(r"(?:single|one) continuous (?:shot|take)", draft, re.I)
                     or not re.search(r"no (?:scene )?cuts", draft, re.I))):
            add("Put “Single continuous shot. No scene cuts.” inside the copyable prompt.")
    return issues


class PromptDraftError(ValueError):
    pass


def finish_prompt_draft(text, source, contract, ask):
    """promptDraft.finishPromptDraft: at most ONE corrective call, checked
    again; a second miss is refused rather than certified."""
    issues = prompt_draft_issues(text, source, contract)
    if not issues:
        return text
    revised = ask("Revise this video prompt draft. Follow the selected vendor guide.\n"
                  f"Original request:\n{source}\nDraft:\n{text}\nCorrections:\n"
                  + "\n".join(issues) + "\n"
                  "Preserve the story, spoken words and total duration. Return only the "
                  "corrected prompt(s) and a brief Duration note.")
    revised = str(revised or "")
    refs = re.findall(r"@(?:Image|Video|Audio)\s*\d+|\b(?:Image|Video|Audio)\s+\d+\b", text)
    if not _DURATION_NOTE.search(revised) or prompt_draft_issues(revised, source, contract):
        raise PromptDraftError("The video prompt still failed its guide checks after one rewrite. "
                               "Shorten the brief and retry; this draft is not validated.")
    if any(r not in revised for r in refs):
        raise PromptDraftError("The rewrite lost a reference tag. This draft is not validated; "
                               "retry with the reference roles stated explicitly.")
    return revised
