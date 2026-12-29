"""`handle_tts` — which provider speaks the line, and what the asset records.

The routing is the whole risk here. A plan casts every character a voice and
every dialogue block speaks in it, so a line auditioned any other way is not an
audition of the take you will get — and `bible_entry_id`, which means "this
recording is the character's timbre reference", has to be recorded in that same
voice, because it is what the reviewer's baseline is.

OpenAI's speech models are gone (2027-01-06). `openai` still ARRIVES, in jobs
that outlived it, and reads as no provider named.
"""
import pytest

import handlers.tts as T


@pytest.fixture
def rec(monkeypatch):
    calls = {"synth": [], "patched": [], "done": []}
    import dialogue_synth as ds

    monkeypatch.setenv("ELEVENLABS_API_KEY", "k")

    def el_synth(voice_id, speech):
        calls["synth"].append((voice_id, speech))
        return b"mp3"

    # A machine with an ElevenLabs key and no local engine, whatever this one has.
    for var in ("DIALOGUE_PROVIDER", "BREEZE_TTS_URL", "QWEN_TTS_URL", "DRAMA_TTS_URL"):
        monkeypatch.delenv(var, raising=False)

    monkeypatch.setattr(ds, "_synth", el_synth)
    monkeypatch.setattr(T.genmedia, "_mp3_duration", lambda d: 2.0)
    monkeypatch.setattr(T.media, "b2_put", lambda *a, **k: None)
    monkeypatch.setattr(T.sb, "job_progress", lambda *a, **k: None)
    monkeypatch.setattr(T.sb, "job_done", lambda jid, **k: calls["done"].append(k))
    monkeypatch.setattr(T.sb, "insert", lambda *a, **k: None)
    monkeypatch.setattr(T.sb, "patch", lambda p, b: calls["patched"].append((p, b)))
    monkeypatch.setattr(T.os, "remove", lambda p: None)
    # Module globals, not builtins: `open(...)` inside tts.py resolves through
    # this module's namespace first, so the patch is scoped to the handler
    # rather than to every fixture and plugin in the session.
    monkeypatch.setattr(T, "open", lambda *a, **k: _Sink(), raising=False)

    def register(*a, **k):
        calls["asset"] = k
        return {"id": "a1"}

    monkeypatch.setattr(T.sb, "register_asset", register)
    calls["rows"] = {}
    monkeypatch.setattr(T.sb, "get", lambda q: calls["rows"].get(q, []))
    return calls


class _Sink:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def write(self, b):
        return len(b)


def run(rec, **payload):
    payload.setdefault("text", "Hold the line.")
    T.handle_tts({"id": "j1", "payload": payload, "project_id": "p1"})
    return rec


def entry_row(eid, voice):
    return (f"bible_entries?id=eq.{eid}&select=id,name,doc",
            [{"id": eid, "name": "Aki", "doc": {"el_voice_id": voice} if voice else {}}])


# ------------------------------------------------------------ routing ----

def lib(name):
    """An ElevenLabs library voice id by its name."""
    import dialogue_synth as ds
    return next(r[0] for r in ds.VOICE_TABLE if r[1] == name)


@pytest.mark.parametrize("preset,name", [
    ("onyx", "Sawyer"), ("echo", "Finley"), ("fable", "Eldrin"),
    ("nova", "Elowen"), ("shimmer", "Talia"), ("alloy", "Elara"),
    (None, "Elara"), ("clone_voice_1", "Elara")])
def test_narration_reads_in_the_stock_voice_nearest_the_old_preset(rec, preset, name):
    """The six OpenAI names are on saved rows and in jobs being retried. Each
    keeps a voice of the same kind; an unknown one is the neutral read."""
    run(rec, **({"voice": preset} if preset else {}))
    assert rec["synth"] == [(lib(name), "Hold the line.")]
    assert rec["asset"]["meta"]["provider"] == "elevenlabs"


def test_every_preset_names_a_library_voice_that_exists():
    import stock_voices as SV
    assert {SV.el_voice_id(p) for p in SV.PRESETS} == {lib(v) for v, _ in SV.PRESETS.values()}


def test_an_explicit_elevenlabs_voice_wins(rec):
    run(rec, el_voice_id=lib("Nora"))
    assert rec["synth"] == [(lib("Nora"), "Hold the line.")]


def test_a_job_naming_a_retired_voice_records_and_files_the_replacement(rec):
    """Queued by an app that has not updated, or retried from last year."""
    run(rec, el_voice_id="EXAVITQu4vr4xnSDxMaL")            # Sarah
    assert rec["synth"] == [(lib("Talia"), "Hold the line.")]
    assert rec["asset"]["meta"]["voice"] == lib("Talia"), "the clip says who spoke"


def test_casting_avoids_the_voice_a_retired_id_now_speaks_in(rec):
    """Two characters would otherwise share one voice, under two ids."""
    character(rec, doc={"voice": "deep gravel, heavy"}, identity="A man.")
    rec["rows"]["bible_entries?project_id=eq.p1&kind=eq.character&select=id,doc"] = [
        {"id": "e2", "doc": {"el_voice_id": "nPczCjzI2devNBz1zQrb"}}, {"id": "e1", "doc": {}}]
    run(rec, bible_entry_id="e1")
    assert rec["synth"][0][0] != lib("Sawyer")


def test_a_speaker_speaks_in_their_cast_voice(rec):
    k, v = entry_row("e1", "voice-aki")
    rec["rows"][k] = v
    run(rec, speaker_entry_id="e1")
    assert rec["synth"][0][0] == "voice-aki"


def test_an_uncast_speaker_degrades_loudly_rather_than_failing(rec):
    k, v = entry_row("e1", None)
    rec["rows"][k] = v
    run(rec, speaker_entry_id="e1")
    assert rec["synth"] == [(lib("Elara"), "Hold the line.")], "a narrated line beats a failed job"
    assert not rec["patched"], "one audition line does not cast anybody"


def test_with_no_speech_engine_at_all_the_refusal_says_what_would_fix_it(rec, monkeypatch):
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    with pytest.raises(RuntimeError, match="Add an ElevenLabs key"):
        run(rec, voice="nova")
    assert not rec["synth"]


# ---------------------------------------------- the character's reference ----

def character(rec, eid="e1", doc=None, name="Rhea", identity="A 56-year-old woman."):
    """One bible row, under every select this handler and `ds` read it with."""
    row = {"id": eid, "name": name, "doc": doc or {}, "identity_line": identity}
    for sel in ("id,name,doc", "id,name,doc,identity_line", "doc"):
        rec["rows"][f"bible_entries?id=eq.{eid}&select={sel}"] = [row]
    return row


@pytest.mark.parametrize("asked", [{}, {"provider": "openai", "voice": "nova"}])
def test_a_reference_is_recorded_in_the_voice_the_character_is_cast_in(rec, asked):
    """Both shapes that used to be pinned to OpenAI: a job naming no engine
    (the plan, a recast) and one naming OpenAI (the voice menu, a retry)."""
    character(rec, doc={"el_voice_id": "voice-aki", "voice_provider": "elevenlabs"})
    run(rec, bible_entry_id="e1", emotion="a dry, low contralto", **asked)
    # No `[sarcastic]`: on a reference that prose is the timbre, not a delivery.
    assert rec["synth"] == [("voice-aki", "Hold the line.")]
    assert rec["patched"] == [("bible_entries?id=eq.e1", {"voice_ref_asset_id": "a1"})]


def test_a_reference_for_an_uncast_character_casts_them(rec):
    """A stock read would be a voice their lines never speak in: the next plan
    casts them, and the reviewer compares takes with that instead."""
    character(rec, doc={"voice": "A deep, gravelly baritone.", "speech_pattern": "clipped",
                        "voice_provider": "openai"}, identity="A 60-year-old man.")
    rec["rows"]["bible_entries?project_id=eq.p1&kind=eq.character&select=id,doc"] = [
        {"id": "e2", "doc": {"el_voice_id": lib("Sawyer")}}, {"id": "e1", "doc": {}}]
    run(rec, bible_entry_id="e1", provider="openai", voice="onyx")
    import dialogue_synth as ds
    voice = rec["synth"][0][0]
    assert voice in {r[0] for r in ds.VOICE_TABLE if r[2] == "m"}
    assert voice != lib("Sawyer"), "another character already speaks in it"
    body = dict(rec["patched"])["bible_entries?id=eq.e1"]
    assert body["voice_ref_asset_id"] == "a1"
    assert ds._voice_of_doc(body["doc"]) == voice, "the cast reads back as their voice"
    assert body["doc"]["speech_pattern"] == "clipped", "the rest of the sheet survives"
    assert rec["asset"]["meta"]["asked_provider"] == "openai", "the clip says who was asked for"


def test_an_outfit_variant_casts_its_parent(rec):
    """Two rows cast apart are one person with two voices."""
    character(rec, "e1", doc={"variant_of": "e0"}, name="Rhea — flight suit")
    character(rec, "e0", doc={"voice": "a cold, clinical alto"})
    run(rec, bible_entry_id="e1")
    by = dict(rec["patched"])
    assert by["bible_entries?id=eq.e0"]["doc"]["el_voice_id"] == rec["synth"][0][0]
    assert by["bible_entries?id=eq.e1"] == {"voice_ref_asset_id": "a1"}


def test_a_failed_recording_casts_nobody(rec, monkeypatch):
    import dialogue_synth as ds
    character(rec, doc={"voice": "deep"})

    def refuse(*_a):
        raise RuntimeError("elevenlabs synth refused (401)")
    monkeypatch.setattr(ds, "_synth", refuse)
    with pytest.raises(RuntimeError, match="401"):
        run(rec, bible_entry_id="e1")
    assert not rec["patched"]


def test_a_local_cast_character_keeps_the_clip_they_were_designed_from(rec):
    """`canonical_ref_asset` answers that clip, and every line is cloned from
    it. So a job naming no live engine records nothing, needs no engine here,
    and cannot fail on a machine that has none."""
    character(rec, doc={"breeze_voice": {"asset_id": "clip-9"}, "voice_provider": "breeze"})
    rec["rows"]["assets?id=eq.clip-9"] = [{"id": "clip-9", "b2_key": "audio/voices/x.mp3"}]
    run(rec, bible_entry_id="e1", provider="openai", voice="nova")
    assert rec["patched"] == [("bible_entries?id=eq.e1", {"voice_ref_asset_id": "clip-9"})]
    assert rec["done"] == [{"output_key": "audio/voices/x.mp3", "output_asset_id": "clip-9"}]
    assert not rec["synth"] and "asset" not in rec


def test_a_designed_clip_that_was_deleted_is_replaced(rec):
    character(rec, doc={"voice": "deep", "breeze_voice": {"asset_id": "gone"},
                        "voice_provider": "breeze"})
    run(rec, bible_entry_id="e1")
    assert rec["synth"], "a new voice is recorded"
    assert dict(rec["patched"])["bible_entries?id=eq.e1"]["doc"]["voice_provider"] == "elevenlabs"


def test_a_character_cast_on_elevenlabs_is_never_recast_for_want_of_a_key(rec, monkeypatch):
    """A local engine could design them a new voice, and that would replace the
    one the episode speaks in without anybody asking."""
    import dialogue_synth as ds
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    monkeypatch.setattr(ds, "resolve_provider", lambda *a, **k: ("breeze", None))
    character(rec, doc={"el_voice_id": "voice-aki"})
    for asked in ({}, {"provider": "elevenlabs", "el_voice_id": "voice-aki"}):
        with pytest.raises(ValueError, match="Rhea is cast on ElevenLabs"):
            run(rec, bible_entry_id="e1", **asked)
    assert not rec["patched"]


# ---------------------------------------------------------- delivery ----

def test_delivery_becomes_a_v3_audio_tag_on_the_elevenlabs_path(rec):
    run(rec, el_voice_id="v", emotion="whispers")
    assert rec["synth"][0][1] == "[whispers] Hold the line."


def test_delivery_is_kept_on_a_narrated_line(rec):
    run(rec, emotion="whispers")
    assert rec["synth"][0][1] == "[whispers] Hold the line."


def test_an_unmapped_delivery_adds_no_tag(rec):
    run(rec, el_voice_id="v", emotion="wistful")
    assert rec["synth"][0][1] == "Hold the line."


# -------------------------------------------------------------- asset ----

def test_the_asset_records_who_spoke_and_through_what(rec):
    k, v = entry_row("e1", "voice-aki")
    rec["rows"][k] = v
    meta = run(rec, speaker_entry_id="e1", speaker="Aki")["asset"]["meta"]
    assert meta["provider"] == "elevenlabs"
    assert meta["voice"] == "voice-aki"
    assert meta["speaker"] == "Aki"
    assert meta["line"] == "Hold the line."
    # What the library filters on.
    assert meta["kind_hint"] == "voice"


def test_an_empty_line_is_refused(rec):
    with pytest.raises(ValueError):
        T.handle_tts({"id": "j1", "payload": {"text": "  "}})


# --------------------------------------------------------- provider ----
# The picker is only real if the worker reads it. The panel this replaced
# shipped a five-engine dropdown that `handle_tts` never looked at, so every
# engine it offered rendered in one stock voice.

def clone_row(rec, **over):
    row = {"id": "c1", "name": "Rei", "provider": "fish", "reference_id": "v1",
           "sample_asset_id": None, "sample_text": "", "status": "ready", **over}
    rec["rows"]["voice_clones?id=eq.c1&select=id,name,provider,reference_id,"
                "sample_asset_id,sample_text,status"] = [row]
    return row


def test_a_retired_provider_reads_as_none_named(rec):
    """`openai` over a character with a cast voice: the voice they speak in."""
    k, v = entry_row("e1", "voice-aki")
    rec["rows"][k] = v
    run(rec, speaker_entry_id="e1", provider="openai", voice="nova")
    assert rec["synth"] == [("voice-aki", "Hold the line.")]
    assert "openai" not in T.PROVIDERS and "openai" in T.RETIRED


def test_an_unknown_provider_falls_back_to_inference_rather_than_failing(rec):
    run(rec, provider="suno", voice="echo")
    assert rec["synth"][0][0] == lib("Finley")


def test_a_clone_provider_with_no_clone_is_refused(rec):
    """Rendering the stock voice instead would sound exactly like a clone that
    failed, which is the confusion the whole panel rewrite is about."""
    with pytest.raises(ValueError, match="cloned voice"):
        T.handle_tts({"id": "j1", "payload": {"text": "hi", "provider": "fish"}})


def test_a_clone_wins_over_a_contradicting_provider(rec, monkeypatch):
    clone_row(rec)
    import voice_clone as VC
    monkeypatch.setattr(VC, "synth", lambda c, t, **k: b"mp3")
    run(rec, voice_clone_id="c1", provider="openai")
    assert rec["asset"]["meta"]["provider"] == "fish"
    assert rec["asset"]["meta"]["voice_clone_id"] == "c1"


def test_a_clone_that_is_still_registering_is_refused(rec):
    clone_row(rec, status="pending")
    with pytest.raises(ValueError, match="not ready"):
        T.handle_tts({"id": "j1", "payload": {"text": "hi", "voice_clone_id": "c1"}})


def test_a_deleted_clone_is_refused(rec):
    with pytest.raises(ValueError, match="no longer exists"):
        T.handle_tts({"id": "j1", "payload": {"text": "hi", "voice_clone_id": "c1"}})


def test_the_delivery_tag_is_placed_only_where_the_engine_reads_one(rec):
    """s2-pro reads v3's bracket grammar; Fish's hosted API applies the clone's
    own prosody and would read a stray tag out loud."""
    assert T._tagged("Hold.", "whispers", "fish-local") == "[whispers] Hold."
    assert T._tagged("Hold.", "whispers", "elevenlabs") == "[whispers] Hold."
    assert T._tagged("Hold.", "whispers", "fish") == "Hold."
    assert T._tagged("Hold.", None, "fish-local") == "Hold."


# ── a designed voice is the SAME voice however it was asked for ─────────────

def test_the_design_branch_builds_the_planner_s_own_sentence():
    """A voice ref made from the bible page and a voice the plan casts have to
    be the same voice.

    The clip a DESIGN produces is not a preview: it becomes the character's
    `voice_ref_asset_id` — what every later line CLONES from, and what the
    reviewer's speaker verifier baselines every take against. This branch used
    to hand the engine the raw delivery note (`Speak A gravelly contralto...`),
    so that reference was designed with no age and no sex in it at all, while
    `dialogue_synth.design_voice` built `A 56-year-old woman, speaking
    English: a gravelly contralto...` for the same character. Two paths
    designing one voice is the drift `voice_engines` exists to end, one layer
    down.
    """
    src = open(T.__file__).read()
    body = src[src.index("# No cast voice and no clone"):]
    body = body[:body.index("voice = f\"{provider}:design\"")]
    assert "ds.voice_instruction(" in body, (
        "the design branch has to use the planner's own builder")
    assert "_speaker_entry(" in body, "...and it needs the identity line to do it"
    # An explicit description still wins — that is a caller describing a voice
    # outright rather than naming a character.
    assert body.index("payload.get(\"instruction\")") < body.index("ds.voice_instruction(")


def test_the_speaker_lookup_fetches_the_identity_line():
    """`_local_voice` and `_el_voice` select `id,name,doc` — enough for a
    voice id and not for a voice. Apparent age and sex live in the identity
    line, which is a COLUMN, not a `doc` key."""
    src = open(T.__file__).read()
    body = src[src.index("def _speaker_entry("):]
    body = body[:body.index("def _el_voice(")]
    assert "identity_line" in body
    # It answers for either spelling: the voice-ref payload sends both, and a
    # line job sends only the speaker.
    assert "_character(payload)" in body
    assert T._character({"speaker_entry_id": "s", "bible_entry_id": "b"}) == "s"
    assert T._character({"bible_entry_id": "b"}) == "b"


def test_a_designed_voice_records_the_sentence_it_was_designed_from():
    """OTHERWISE THE FIX IS INVISIBLE, which is how it was reported: the
    enrichment happens HERE, at render time, from `doc.voice` plus the
    speaker's identity line — so it is in neither the job payload nor the
    asset, and the prompt modal (which renders the payload) shows the same
    bare prose whether the engine got "a low warm alto..." or "A 24-year-old
    woman, speaking English: a low warm alto...". A correct render and a
    broken one looked identical from every surface in the app.

    `dialogue_synth.design_voice` already records its own instruction; this
    branch did not.
    """
    src = open(T.__file__).read()
    meta = src[src.index('meta={"line": text'):]
    meta = meta[:meta.index("origin=") if "origin=" in meta[:200] else 400]
    assert '"instruction": designed' in meta, (
        "the designed instruction has to reach the asset")
    # ...and it is what was SENT, so an empty description records the
    # engine's own fallback rather than "".
    body = src[src.index("# No cast voice and no clone"):]
    body = body[:body.index('voice = f"{provider}:design"')]
    assert "designed = design or fallback" in body
    assert "m.design(designed," in body, "record the same string that was sent"


# ── a LOCAL engine's design IS the character's cast ─────────────────────────

class _StubEngine:
    """The shape `voice_engines.engine(...)` returns, minus the GPU."""
    DEFAULT_INSTRUCTION = "Speak clearly and naturally."

    def __init__(self):
        self.designed = []

    def enabled(self):
        return True

    def design(self, instruction, text, seed=42):
        self.designed.append((instruction, text))
        return b"wav"

    def to_mp3(self, data):
        return b"mp3"


@pytest.fixture
def breeze(rec, monkeypatch):
    """A breeze that designs, over an entry that carries prose and no cast."""
    import voice_engines as ENG
    eng = _StubEngine()
    monkeypatch.setattr(ENG, "engine", lambda name: eng)
    doc = {"voice": "A gravelly contralto.", "speech_pattern": "clipped"}
    rec["rows"]["bible_entries?id=eq.e1&select=id,name,doc"] = [
        {"id": "e1", "name": "Rhea", "doc": doc}]
    rec["rows"]["bible_entries?id=eq.e1&select=id,name,doc,identity_line"] = [
        {"id": "e1", "name": "Rhea", "doc": doc,
         "identity_line": "A 56-year-old woman."}]
    rec["rows"]["bible_entries?id=eq.e1&select=doc"] = [{"doc": doc}]
    rec["engine"] = eng
    return rec


def _entry_patch(rec):
    return next(b for p, b in rec["patched"] if p.startswith("bible_entries?id=eq.e1"))


def test_a_designed_local_voice_is_READ_BACK_as_a_cast_voice(breeze):
    """THE ROUND TRIP, because each half looked correct on its own.

    `handle_tts` wrote `voice_ref_asset_id` and nothing else, which is the
    whole job on ElevenLabs (the voice is a library id the planner writes from
    a table) and half of it on a local engine, where the RECORDING is the
    voice. `dialogue_synth._voice_of_doc` is the only reader, and it answered
    None — so every character came out with a timbre clip on the bible page
    and no cast voice, `plan_lines` refused every block, and a 29-beat episode
    rendered entirely on voice-timbre refs. Nothing errored anywhere.

    Assert through `_voice_of_doc` rather than on the keys: the two files have
    to agree about the SPELLING as well as the write.
    """
    import dialogue_synth as ds
    run(breeze, provider="breeze", speaker_entry_id="e1", bible_entry_id="e1")

    body = _entry_patch(breeze)
    assert body["voice_ref_asset_id"] == "a1", "the timbre pin still happens"
    assert ds._voice_of_doc(body["doc"]) == "breeze:a1", (
        "the designed clip has to read back as this character's cast voice")


def test_the_cast_write_keeps_the_rest_of_the_sheet(breeze):
    """`doc` is ONE jsonb column, so a patch that did not read-modify-write
    would drop the writer's voice prose, the speech pattern and every other
    field on the character sheet."""
    run(breeze, provider="breeze", speaker_entry_id="e1", bible_entry_id="e1")
    doc = _entry_patch(breeze)["doc"]
    assert doc["voice"] == "A gravelly contralto."
    assert doc["speech_pattern"] == "clipped"


def test_the_cast_records_what_the_clip_SAYS(breeze):
    """Every later line CLONES from this clip, and a clone is given
    (audio, text) — so the reference text is not bookkeeping, it is the half
    that makes the clip usable. Same shape `cast_local_voice` stores."""
    run(breeze, provider="breeze", speaker_entry_id="e1", bible_entry_id="e1")
    dv = _entry_patch(breeze)["doc"]["breeze_voice"]
    assert dv["asset_id"] == "a1"
    assert dv["ref_text"] == "Hold the line.", "what was actually recorded"
    assert dv["instruction"], "and the sentence it was designed from"


def test_an_elevenlabs_voice_reference_still_writes_only_the_pin(rec):
    """Nothing changes for the engine whose voice is a library id: its cast is
    the planner's table lookup, and writing a `doc` here would claim this clip
    is the voice."""
    k, v = entry_row("e1", "voice-aki")
    rec["rows"][k] = v
    run(rec, el_voice_id="voice-aki", bible_entry_id="e1")
    assert _entry_patch(rec) == {"voice_ref_asset_id": "a1"}


def test_a_line_read_in_an_ALREADY_CAST_voice_does_not_recast(rec, monkeypatch):
    """The clone branch: the entry is cast, this job is one line read in that
    voice, and repointing the character's voice at a single line's recording
    would replace a purpose-built timbre reference with a performance."""
    import voice_engines as ENG
    import dialogue_synth as ds
    monkeypatch.setattr(ENG, "engine", lambda name: _StubEngine())
    monkeypatch.setattr(ds, "_local_line", lambda *a, **k: b"mp3")
    doc = {"breeze_voice": {"asset_id": "design-clip"}, "voice_provider": "breeze"}
    for q in ("bible_entries?id=eq.e1&select=id,name,doc",
              "bible_entries?id=eq.e1&select=id,name,doc,identity_line"):
        rec["rows"][q] = [{"id": "e1", "name": "Rhea", "doc": doc,
                           "identity_line": "A 56-year-old woman."}]
    run(rec, provider="breeze", speaker_entry_id="e1", bible_entry_id="e1")
    assert "doc" not in _entry_patch(rec), "an existing cast is not repointed"


def test_a_designed_clip_records_the_transcript_a_CLONE_will_need(breeze):
    """Without this the cast is real and every line throws.

    `dialogue_synth._ref_text` reads `meta.speech_text` and RAISES
    ("records no transcript") when it is absent — a clone is handed
    (audio, transcript) and a reference that cannot say what it says is not a
    reference. `handle_tts` recorded `meta.line`, which is the text BEFORE
    `_speech_text` decided what this engine does with its vocal events.

    The failure lands inside `handle_master_pass`'s synth guard, so the block
    degrades to voice-timbre refs — the exact symptom the cast write above
    exists to end, arriving one layer down and looking identical.
    """
    import dialogue_synth as ds
    run(breeze, provider="breeze", speaker_entry_id="e1", bible_entry_id="e1")
    meta = breeze["asset"]["meta"]
    assert meta.get("speech_text"), "a local clip has to record its transcript"

    # The round trip: what the clip RECORDS is what `_ref_text` ASKS FOR.
    # Asserting the key by name would pass just as well with the two files
    # disagreeing about its spelling, which is the whole failure here.
    saved = ds.sb.asset_by_id
    try:
        ds.sb.asset_by_id = lambda aid: {"id": aid, "meta": meta}
        assert ds._ref_text("a1") == meta["speech_text"]
    finally:
        ds.sb.asset_by_id = saved


def test_explicit_strict_elevenlabs_never_falls_back(rec, monkeypatch):
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    with pytest.raises(ValueError, match="fallback is disabled"):
        T.handle_tts({"id": "strict", "payload": {"provider": "elevenlabs", "strict_provider": True, "el_voice_id": "voice", "text": "Hello"}})
    assert not rec["synth"]


def test_strict_provider_rejects_unknown_engine(rec):
    with pytest.raises(ValueError, match="provider is unavailable"):
        T.handle_tts({"id": "strict", "payload": {"provider": "typo", "strict_provider": True, "text": "Hello"}})
    assert not rec["synth"]


def test_strict_openai_is_refused_rather_than_stood_in_for(rec):
    with pytest.raises(ValueError, match="provider is unavailable"):
        T.handle_tts({"id": "strict", "payload": {"provider": "openai", "strict_provider": True, "text": "Hello"}})
    assert not rec["synth"]


# ── a machine with only a LOCAL engine ──────────────────────────────────────

@pytest.fixture
def local_only(breeze, monkeypatch):
    import dialogue_synth as ds
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    monkeypatch.setattr(ds, "resolve_provider", lambda *a, **k: ("breeze", None))
    return breeze


def test_a_local_engine_designs_the_stock_voice(local_only):
    run(local_only, voice="onyx")
    instruction, _text = local_only["engine"].designed[0]
    assert "deep, low" in instruction
    assert not local_only["patched"], "narration casts nobody"


def test_a_local_engine_casts_an_uncast_character_for_their_reference(local_only):
    import dialogue_synth as ds
    run(local_only, bible_entry_id="e1", provider="openai", voice="nova")
    instruction, _text = local_only["engine"].designed[0]
    assert "56-year-old woman" in instruction, "designed from the sheet, not the preset"
    assert ds._voice_of_doc(_entry_patch(local_only)["doc"]) == "breeze:a1"
