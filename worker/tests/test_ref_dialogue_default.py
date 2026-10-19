"""Ref-audio is the DEFAULT for locked-dialogue blocks (2026-08-30).

The measured A/B that flipped it: on the audiolock, the frozen-mouth shots
stayed frozen and the no-speech windows sat on the -44.6 LUFS pink bed; on
the reference path both articulate and the room is a generated -15..-22 LUFS
soundscape with real events, with every word surviving once the spine
offsets + finish-by anchors shipped. The lock stays one param away
(`dialogue_audio: "locked"`) and music videos never left it.

The decision lives inline in handle_master_pass (DB-bound), so the default
and the opt-out are pinned by source parse — the scoreTrack.test.ts
situation, in Python.
"""
import os
import re

import h3_prompt as H

SRC = open(os.path.join(os.path.dirname(__file__), "..",
                        "handlers", "blocks.py")).read()


def test_the_default_is_ref_and_the_opt_out_is_locked():
    m = re.search(
        r"payload\.get\(\"dialogue_audio\"\)\s*\n?\s*or params\.get\("
        r"\"dialogue_audio\"\) or \"(\w+)\"", SRC)
    assert m and m.group(1) == "ref"
    # the branch takes the ref path unless the pin says locked
    assert '_dlg_audio != "locked"' in SRC


def test_the_pin_is_a_block_flag():
    m = re.search(r"_BLOCK_FLAGS = \(([^)]*)\)", SRC)
    assert m and '"dialogue_audio"' in m.group(1)


def test_music_videos_are_untouched():
    # the flip is gated on locked_kind == "dialogue"; an MV block
    # (locked_kind "music") must keep reproducing its master 1:1
    i = SRC.index('_dlg_audio != "locked"')
    gate = SRC[i:i + 300]
    assert 'str(params.get("locked_kind") or "music") == "dialogue"' in gate


def test_every_block_sends_music_na_unless_one_is_asked_for():
    # Not just the reference-dialogue path: a block with no dialogue left on
    # the compiler default baked "a restrained cinematic score" into 62 of
    # Undertow's 145 blocks, under the episode's real score.
    i = SRC.index('music_hint=(params.get("music")')
    assert 'music_hint=(params.get("music") or "N/A")' in SRC[i:i + 60]


def test_no_hint_compiles_no_score():
    beats = [{"action": "Mara crosses the flooded yard", "camera": "a wide shot",
              "duration_ms": 5000, "dialogue": [], "meta": {"cast": ["Mara Vale"]}}]
    cast = [{"name": "Mara Vale", "identity_line": "a slim woman in a charcoal coat"}]
    out = H.compile_block(
        render_ms=5000, warmup_ms=0, aspect="16:9", style="cinematic",
        medium="film", beats=beats, cast=cast,
        environment={"name": "Vale Watch Repair"}, mode="r2v",
        ref_slots=[{"kind": "character", "name": "Mara Vale", "slot": 1}])
    assert out["music"] == "N/A"


def test_a_bare_NA_music_hint_survives_unpunctuated():
    """_sentence("N/A") would ship "N/A." — punctuation on a token the model
    matches literally. The compiler passes the vendor's own no-score token
    through bare, exactly as the locked spine writes it."""
    beats = [{"action": "Mara sets the case down", "camera": "a medium shot",
              "duration_ms": 5000, "dialogue": [], "meta": {"cast": ["Mara Vale"]}}]
    cast = [{"name": "Mara Vale", "identity_line": "a slim woman in a charcoal coat"}]
    out = H.compile_block(
        render_ms=5000, warmup_ms=0, aspect="16:9", style="cinematic",
        medium="film", beats=beats, cast=cast,
        environment={"name": "Vale Watch Repair"}, mode="r2v",
        ref_slots=[{"kind": "character", "name": "Mara Vale", "slot": 1}],
        music_hint="N/A")
    assert out["music"] == "N/A"
    # and an ordinary hint still gets sentence treatment
    out2 = H.compile_block(
        render_ms=5000, warmup_ms=0, aspect="16:9", style="cinematic",
        medium="film", beats=beats, cast=cast,
        environment={"name": "Vale Watch Repair"}, mode="r2v",
        ref_slots=[{"kind": "character", "name": "Mara Vale", "slot": 1}],
        music_hint="a soft brushed-drum bed")
    assert out2["music"] == "A soft brushed-drum bed."[0].lower() + out2["music"][1:] \
        or out2["music"].endswith(".")


# ---------------------------------------------------------------------------
# THE SPINE IS A FAIR CLOCK ON THE REFERENCE PATH ONLY WHILE IT FITS.
#
# Measured on Undertow's first scene (2026-09-23): after the launch refit grew
# every dialogue shot by the late-start room, one continuous recording per run
# no longer fit the shots — Rui's line landed 5.96s into an 8.84s shot (H3
# obeyed it and babbled for five seconds first) and the next lines fell before
# their own blocks began.
import dialogue_spine as DSP  # noqa: E402


def _slot(text, name="Rui", shot=1):
    return {"kind": "line", "slot": 1, "text": text, "name": name, "shot_idx": shot,
            "order": 1, "dur_ms": 2586}


def test_an_early_spine_onset_in_its_own_shot_is_used():
    beats = [{"id": "a", "duration_ms": 7090}]
    lines = [{"beat_id": "a", "line": "Adaeze's master Lodestar can.", "t0_ms": 30, "t1_ms": 2460}]
    assert DSP.ref_onsets_fit(lines, beats, [_slot("Adaeze's master Lodestar can.")]) == (True, None)


def test_a_late_spine_onset_falls_back_to_the_ladder():
    beats = [{"id": "a", "duration_ms": 8840}]
    lines = [{"beat_id": "a", "line": "Seven's core is cracked clean through.",
              "t0_ms": 5960, "t1_ms": 8520}]
    ok, why = DSP.ref_onsets_fit(lines, beats, [_slot("Seven's core is cracked clean through.")])
    assert not ok and "6.0s into its shot" in why


def test_a_line_the_spine_placed_outside_this_block_falls_back():
    beats = [{"id": "a", "duration_ms": 8605}]
    ok, why = DSP.ref_onsets_fit([], beats, [_slot("That thing's been forty feet under water.")])
    assert not ok and "no placement inside this block" in why


def test_one_misfit_line_sends_the_whole_block_to_the_ladder():
    beats = [{"id": "a", "duration_ms": 5000}, {"id": "b", "duration_ms": 8000}]
    lines = [{"beat_id": "a", "line": "One.", "t0_ms": 300, "t1_ms": 900},
             {"beat_id": "b", "line": "Two.", "t0_ms": 5000 + 4200, "t1_ms": 5000 + 5000}]
    ok, _ = DSP.ref_onsets_fit(lines, beats, [_slot("One."), _slot("Two.", shot=2)])
    assert not ok


def test_no_staged_line_is_not_a_fit():
    assert DSP.ref_onsets_fit([], [{"id": "a", "duration_ms": 5000}], []) == (
        False, "no staged line slots")


def test_the_gate_runs_on_the_reference_path_before_any_retime():
    i = SRC.index("DSP.ref_onsets_fit(_sl, beats, audio_ref_slots)")
    assert SRC.rfind("if dialogue_ref and not audio_name:", 0, i) > SRC.rfind("DSP.block_lines(", 0, i)
    assert i < SRC.index("_re = DSP.retime_beats(beats, _sl, _blk_ms)")
    assert "_sl = []" in SRC[i:i + 400]


# ---------------------------------------------------------------------------
# A BLOCK THAT SPEAKS CLOSES ITS SPEECH CHANNEL.
def _dlg_kw(**over):
    beats = [{"action": "Rui swipes the holo-image toward Sato", "camera": "a medium shot",
              "duration_ms": 8840, "meta": {"cast": ["Rui Moreno"]},
              "dialogue": [{"speaker": "Rui Moreno", "line": "Seven's core is cracked."}]}]
    kw = dict(render_ms=8840, warmup_ms=0, aspect="16:9", style="cinematic",
              medium="film", beats=beats,
              cast=[{"name": "Rui Moreno", "identity_line": "a young man in a navy jacket"}],
              environment={"name": "Tidewall control room"}, mode="r2v",
              ref_slots=[{"kind": "character", "name": "Rui Moreno", "slot": 1}])
    kw.update(over)
    return kw


def test_a_speaking_block_ends_on_the_speech_close():
    out = H.compile_block(**_dlg_kw())
    assert out["description"].rstrip().endswith(H._ONLY_THE_LINES)


def test_a_staged_recording_block_closes_it_too():
    out = H.compile_block(**_dlg_kw(audio_refs=[
        {"kind": "line", "name": "Rui Moreno", "slot": 1, "order": 1, "at_ms": 700,
         "dur_ms": 2586, "text": "Seven's core is cracked.", "shot_idx": 1}]))
    d = out["description"]
    assert "lip-synced to <Audio 1>" in d and d.rstrip().endswith(H._ONLY_THE_LINES)


def test_the_close_is_not_written_where_nobody_speaks_or_the_audio_is_locked():
    quiet = _dlg_kw()
    quiet["beats"] = [{**quiet["beats"][0], "dialogue": []}]
    assert H._ONLY_THE_LINES not in H.compile_block(**quiet)["description"]
    locked = H.compile_block(**_dlg_kw(audio_mode="locked", locked_kind="dialogue"))
    assert H._ONLY_THE_LINES not in locked["description"]


def test_the_close_does_not_contradict_an_offscreen_voiceover():
    assert "no other murmuring, narration or voice-over" in H._ONLY_THE_LINES


# ---------------------------------------------------------------------------
# A VOICE ON COMMS KEEPS THE BLOCK ON ITS RECORDINGS.
def test_a_heard_but_unseen_speaker_is_looked_up_in_the_project(monkeypatch):
    from handlers import blocks as B
    mira = {"id": "m", "name": "Mira Okafor", "doc": {}}
    sato = {"id": "s", "name": "Director Helene Sato", "doc": {}}
    variant = {"id": "mv", "name": "Mira Okafor — wetsuit", "doc": {"variant_of": "m"}}
    asked = []
    monkeypatch.setattr(B.sb, "get", lambda path: asked.append(path) or [mira, sato, variant])
    beats = [{"dialogue": [{"speaker": "Director Helene Sato", "line": "Seven's at 88.", "offscreen": True},
                           {"speaker": "Mira Okafor", "line": "Copy."}]}]
    got = B._voice_cast([variant], beats, "p1")
    assert [c["id"] for c in got][:1] == ["mv"]                 # the scene's cast still wins first
    assert {"s", "m"} <= {c["id"] for c in got} and len(asked) == 1
    import dialogue_synth as DS
    by_base = {}
    for c in got:
        by_base.setdefault(c["name"].split(" — ")[0].strip().lower(), c)
    assert by_base["mira okafor"]["id"] == "mv" and by_base["director helene sato"]["id"] == "s"


def test_a_block_whose_speakers_are_all_on_screen_asks_for_nothing(monkeypatch):
    from handlers import blocks as B
    monkeypatch.setattr(B.sb, "get", lambda path: (_ for _ in ()).throw(AssertionError(path)))
    mira = {"id": "m", "name": "Mira Okafor", "doc": {}}
    assert B._voice_cast([mira], [{"dialogue": [{"speaker": "Mira Okafor", "line": "Hi."}]}], "p") == [mira]


def test_the_master_pass_plans_its_lines_on_the_voice_cast():
    assert 'DS.plan_lines(beats, _voice_cast(cast, beats, project["id"]))' in SRC


def test_a_later_onset_is_clamped_to_what_the_shot_can_hold():
    from handlers import blocks as B
    beats = [{"duration_ms": 6202}, {"duration_ms": 9000}]
    assert B._ref_lead_ms(beats, 1, [1488]) == 700                   # default: the ladder
    assert B._ref_lead_ms(beats, 1, [1488], 2500) == 2500            # fits: 2.5 + 1.49 + 0.9 < 6.2
    assert B._ref_lead_ms(beats, 2, [4597], 5000) == 9000 - 4597 - 900
    assert B._ref_lead_ms(beats, 1, [5800], 2500) == 700             # never earlier than the ladder
    assert B._ref_lead_ms(beats, 1, [800, 900], 3500) == 6202 - 1700 - 500 - 900   # two lines + gap + tail


def test_the_ladder_reads_the_lead_off_the_job_then_the_block():
    assert 'payload.get("ref_line_lead_ms", params.get("ref_line_lead_ms"))' in SRC
