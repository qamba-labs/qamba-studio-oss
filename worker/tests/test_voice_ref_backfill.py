"""Voice-timbre refs for RETURNING and RECAST cast, not just new entries.

The gap this closes was written down as a known one and survived being
written down. `plan_storyboard` queued a `tts` job per speaking character
inside the new-entries loop — so:

a character carried over from a previous episode never got a timbre clip,
because they were not new — and a plan is the only thing that queues these in
bulk. It catches returning cast who predate the feature, entries added by hand
in the bible, and anyone whose `tts` job failed or was cancelled.

NOT a recast: `director_tools.recast_voice` nulls `voice_ref_asset_id` and
queues its own replacement in the same call, so that path looks after itself.
What it leaves behind if its OWN job dies is the residue this picks up.

The failure never raises. The block simply stages one fewer audio ref, and only
on the timbre fallback path, so it reads as a quality wobble.
"""
import llm


STORY = {
    "characters": [
        {"name": "Ada", "voice": "a low, gravelly voice"},
        {"name": "Ren", "voice": "bright, quick"},
        {"name": "Silent Bob", "voice": "n/a"},
    ],
    "scenes": [{"beats": [
        {"dialogue": [{"speaker": "Ada", "line": "You brought the ledger."},
                      {"speaker": "Ren", "line": "I brought a copy."}]},
        {"dialogue": [{"speaker": "Ada", "line": "Then it is not the ledger."}]},
    ]}],
}
NAME_TO_ID = {("character", "ada"): "e-ada",
              ("character", "ren"): "e-ren",
              ("character", "silent bob"): "e-bob"}


def rows(**over):
    base = {"e-ada": {"id": "e-ada", "name": "Ada", "voice_ref_asset_id": None},
            "e-ren": {"id": "e-ren", "name": "Ren", "voice_ref_asset_id": None},
            "e-bob": {"id": "e-bob", "name": "Silent Bob",
                      "voice_ref_asset_id": None}}
    for k, v in over.items():
        base[k] = {**base[k], **v}
    return lambda eid: base.get(eid)


def call(fetch):
    return llm.speakers_needing_voice_refs(
        STORY, name_to_id=NAME_TO_ID, fetch_entry=fetch)


def test_a_returning_character_with_no_clip_is_queued():
    """The bug, stated: nothing here is new, so the old loop queued nothing."""
    assert [r["name"] for r, _l in call(rows())] == ["Ada", "Ren"]


def test_a_character_whose_clip_went_missing_is_re_queued():
    """A recast queues its own replacement; this is the case where that job
    died, or where the clip was never made at all."""
    need = call(rows(**{"e-ren": {"voice_ref_asset_id": None},
                        "e-ada": {"voice_ref_asset_id": "a1"}}))
    assert [r["name"] for r, _l in need] == ["Ren"]


def test_a_character_who_already_has_a_clip_is_not_re_synthesized():
    """A voice ref is a fact about the CHARACTER, not the episode. That covers
    an old OpenAI recording, which is a file and still plays; and a character
    created by THIS plan, whose clip a local engine designed while casting —
    re-recording that one replaces the voice every line is cloned from."""
    assert call(rows(**{"e-ada": {"voice_ref_asset_id": "a1"},
                        "e-ren": {"voice_ref_asset_id": "a2"}})) == []


def test_a_character_who_never_speaks_gets_no_clip():
    assert "Silent Bob" not in [r["name"] for r, _l in call(rows())]


def test_the_line_offered_is_one_the_character_actually_says():
    by_name = {r["name"]: line for r, line in call(rows())}
    assert by_name["Ada"] == "You brought the ledger."
    assert by_name["Ren"] == "I brought a copy."


def test_an_entry_that_vanished_is_skipped_not_crashed_on():
    assert call(lambda eid: None) == []


# ── what the job says ───────────────────────────────────────────────────────

def ref(doc, name="Ada — flight suit"):
    return llm.voice_ref_payload({"id": "e-ada", "name": name, "doc": doc},
                                 "You brought the ledger.")


def test_the_job_names_the_elevenlabs_voice_the_character_was_cast_in():
    p = ref({"el_voice_id": "v-ada", "voice_provider": "elevenlabs",
             "el_model": "eleven_v4"})
    assert (p["provider"], p["el_voice_id"], p["el_model"]) == \
        ("elevenlabs", "v-ada", "eleven_v4")
    assert p["speaker_entry_id"] == p["bible_entry_id"] == "e-ada"
    assert p["text"] == "You brought the ledger."
    assert p["label"] == "voice ref · Ada"
    assert "voice" not in p, "a preset name is what OpenAI's voices were"
    assert "emotion" not in p, "the cast voice already is what that prose described"


def test_the_job_names_a_local_engine_and_no_library_voice():
    p = ref({"breeze_voice": {"asset_id": "clip"}, "voice_provider": "breeze"})
    assert p["provider"] == "breeze"
    assert "el_voice_id" not in p and "el_model" not in p


def test_a_character_cast_on_an_engine_this_build_lacks_gets_no_job():
    """A project planned in the hosted studio can name one. Read as an
    ElevenLabs id it fails, and one failed reference cancels the episode."""
    assert ref({"qwen_audio_voice": "Luna_v3.1", "voice_provider": "qwen-audio"}) is None


def test_a_character_nothing_could_cast_gets_NO_job():
    """It could only fail, and `launch_render` waits for every job in this
    list: one failed voice would cancel the whole episode."""
    assert ref({}) is None
    assert ref({"voice_provider": "openai"}) is None


def test_the_plan_loop_drops_the_ones_with_nothing_to_record():
    import inspect
    src = inspect.getsource(llm.plan_storyboard)
    loop = src[src.index("speakers_needing_voice_refs("):]
    loop = loop[:loop.index("elif medium != \"music_video\"")]
    assert loop.index("if body is None:") < loop.index("sb.insert(") < \
        loop.index("ref_jobs.append(")
    assert "silent.append" in loop, "and says who has no reference"
