"""Give a dialogue-free take a new sound when its own carries music or speech
the plan never asked for (research/maestro2/audio-voice.md §4.3 fix 1 and
§5.3 — ranked item #3).

27 of Undertow EP01's 62 dialogue-free blocks performed a score H3 wrote on its
own (the old default score line), 3 more only babbled, and the Dialogue lane
played that score 20.8 LU over the episode's real one. FMT 23 fixes new
renders and does nothing for a take already rendered. The note's remedy keeps
the PICTURE and replaces the SOUND: MMAudio watches the take and writes a new
soundtrack with "music, speech, voices" as its negative prompt at cfg 4.5 and
25 steps (it samples a real uncond branch, so the negative does something),
and `v2a_gen` muxes it onto the take with `-c:v copy` as a new take of the
block. That machinery already existed (handlers/v2a.py, and the cue sheet's
`replace` policy for one ambience cue); what did not exist is CHOOSING the
takes that need it. This chooses them, from their reviews:

  * music  — the review raised UNREQUESTED_MUSIC (reviewer/music_bed.py);
  * speech — UNSCRIPTED_SPEECH or STRAY_SPEECH (reviewer/babble.py);

and only where replacing is safe: the block scripts no line (MMAudio writes no
words, and a block's words share one track with its room), its audio is not
locked to a recording or a master, and its active take is not already a
replacement — a second pass is a decision, so the block has to be named.

It sits behind the cue sheet op's own gate (`rescore_beds`): a dry run lists
the candidates and why any flagged block was left; `confirm` queues one render
per block. The new take lands PENDING (`activate: review`) unless asked to
replace — MMAudio's mono 44.1 kHz foley can sound thinner than H3's stereo room
(audio-voice.md §6), so it is compared before it plays. Each render asks for a
take review of its own, which measures the new take's loudness (placement then
levels it as a bed, §5.7) and re-runs the music and babble checks on it.

Pure.
"""
import zlib

NEGATIVE = "music, speech, voices"
CFG = 4.5
STEPS = 25
MODEL_KEY = "mmaudio-large-44k-v2"
REASON_CODES = {"music": ("UNREQUESTED_MUSIC",),
                "speech": ("UNSCRIPTED_SPEECH", "STRAY_SPEECH")}
PROMPT_MAX = 200


def reasons_of(review, want=tuple(REASON_CODES)):
    """Which of `want` a take review flags. Pure."""
    codes = {i.get("code") for i in (review or {}).get("issues") or [] if isinstance(i, dict)}
    return [r for r in want if codes & set(REASON_CODES.get(r, ()))]


def prompt_of(compiled_prompt):
    """What MMAudio is told the scene sounds like: the block's own compiled
    soundscape — already scrubbed of speech-like ambience (FMT 24) — clipped at
    a sentence end. MMAudio conditions on the frames; the prompt only names the
    sources the picture may not make obvious."""
    s = str((compiled_prompt or {}).get("soundscape") or "").strip() \
        if isinstance(compiled_prompt, dict) else ""
    if len(s) <= PROMPT_MAX:
        return s
    cut = s[:PROMPT_MAX]
    end = cut.rfind(". ")
    return cut[:end + 1] if end > 40 else cut.rstrip()


def candidates(blocks, *, speaks, takes, reviews, reasons=("music",), block_ids=None):
    """-> (todo, skipped).

    blocks:    generation_blocks rows {id, idx, audio_mode, active_take_id}
    speaks:    {block_id: True when the block scripts any line}
    takes:     {take_id: {asset_id, kind}}
    reviews:   {take_id: the newest take review {issues}}
    reasons:   which flags make a candidate ("music", "speech")
    block_ids: re-score exactly these, flagged or not

    todo: [{block_id, block, take_id, asset_id, reasons, seed}]
    skipped: [{block_id, block, why}] — every flagged (or named) block that
    cannot be re-scored, and why. Pure."""
    want = [r for r in (reasons or ()) if r in REASON_CODES]
    named = set(block_ids or []) or None
    todo, skipped = [], []
    for b in sorted(blocks or [], key=lambda b: int(b.get("idx") or 0)):
        if named is not None and b.get("id") not in named:
            continue
        label = "b%d" % (int(b.get("idx") or 0) + 1)
        tid = b.get("active_take_id")
        take = takes.get(tid) if tid else None
        flags = reasons_of(reviews.get(tid), want) if take else []
        if named is None and not flags:
            continue

        def skip(why):
            skipped.append({"block_id": b.get("id"), "block": label, "why": why})
        if not take or not take.get("asset_id"):
            skip("it has no rendered take")
            continue
        if speaks.get(b.get("id")):
            skip("it scripts a line, and its words share one track with its room — "
                 "re-render it instead")
            continue
        if b.get("audio_mode") == "locked":
            skip("its sound is locked to a recording or a master track")
            continue
        if take.get("kind") == "audio" and named is None:
            skip("its active take is already a replacement — name the block to re-score "
                 "it again")
            continue
        todo.append({"block_id": b["id"], "block": label, "take_id": tid,
                     "asset_id": take["asset_id"], "reasons": flags,
                     "seed": zlib.crc32(str(b["id"]).encode()) & 0x7FFFFFFF})
    return todo, skipped


def job_row(c, *, prompt, project_id=None, episode_id=None, priority=5, activate="review",
            review=True):
    """The v2a_gen job that re-scores one candidate. Pure. `review` False skips
    the new take's own review — for a plane with no reviewer (a local project),
    where a queued take_review could only fail."""
    why = "+".join(c.get("reasons") or []) or "named"
    return {"kind": "v2a_gen", "lane": "gpu", "status": "queued", "priority": int(priority),
            "project_id": project_id, "episode_id": episode_id,
            "model_id": "%s-local" % MODEL_KEY,
            "payload": {k: v for k, v in {
                "source_asset_id": c["asset_id"], "block_id": c["block_id"],
                "take_id": c["take_id"], "prompt": prompt or "", "negative": NEGATIVE,
                "cfg": CFG, "steps": STEPS, "seed": c["seed"], "model_key": MODEL_KEY,
                "activate": "replace" if activate == "replace" else "review",
                "review": True if review is not False else None, "project_id": project_id,
                "label": "re-score %s · %s" % (c["block"], why)}.items() if v is not None}}
