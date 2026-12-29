"""The pre-GPU contract check (h3_contract, director-prompting.md A5): clean on what
the compiler emits today, and one finding per defect class the Undertow review
measured, each made by mutating the real compiled text.
"""
import pytest

import h3_contract as C
import h3_prompt as H
import test_no_bookkeeping as T


def _run(case="recorded lines", mutate=None, **over):
    kw = T.CASES[case]
    text = H.full_prompt_text(H.compile_block(**kw))
    if mutate:
        text = mutate(text)
    lines = [(d["speaker"], d["line"]) for b in kw["beats"] for d in b.get("dialogue") or []]
    pics = sum(1 for s in kw["ref_slots"] if s["kind"] in ("character", "chain", "chain_cut"))
    locked = kw.get("audio_mode") == "locked"
    args = dict(lines=lines, staged={"Picture": pics, "Audio": 1 if locked else len(kw.get("audio_refs") or []),
                                     "Video": 0},
                render_ms=kw["render_ms"], locked=locked, locked_kind=kw.get("locked_kind", "music"))
    args.update(over)
    return C.validate(text, **args)


@pytest.mark.parametrize("case", sorted(T.CASES))
def test_every_current_block_shape_is_clean(case):
    assert _run(case) == []


def _has(found, words):
    assert any(words in f for f in found), found


# [Shot 1] of the fixture as the compiler writes it: the prose says "Rui" and
# "Sato", and each binds to its subject at first mention.
SHOT_1 = ("<Subject 1> (Rui Moreno — a young man in a navy jacket) swipes the holo-image toward <Subject 2> (Helene Sato — a woman in a grey suit).")


def test_the_fixture_sentence_the_mutations_target_is_really_compiled():
    """A mutation that does not apply tests nothing: `str.replace` on a
    sentence that is not there returns the text unchanged, and the finding the
    test wanted then has to come from somewhere else or not at all."""
    kw = T.CASES["recorded lines"]
    assert SHOT_1 in H.full_prompt_text(H.compile_block(**kw))


def test_a_missing_or_doubled_field():
    _has(_run(mutate=lambda t: t.replace("\n\nsummary:\n", "\n\n")), "'summary' appears 0 times")
    _has(_run(mutate=lambda t: t + "\n\nnon_diegetic_music:\nN/A"), "'non_diegetic_music' appears 2 times")
    _has(_run(mutate=lambda t: t + "\n\nsound_design:\nrain"), "unexpected field label(s): sound_design")


def test_shot_numbering_and_stamps():
    _has(_run(mutate=lambda t: t.replace("[Shot 2]", "[Shot 3]")), "not numbered")
    _has(_run(mutate=lambda t: t.replace("At 00:04.900", "At 00:09.900")), "past the 8800 ms render")
    _has(_run(mutate=lambda t: t.replace("[Shot 2] At 00:04.900,", "[Shot 2]")), "has no 'At MM:SS.mmm'")


def test_the_summary_task_tag():
    import re
    _has(_run(mutate=lambda t: re.sub(r"\[[^\]]*\] The target video", "The target video", t, count=1)),
         "vendor task tag")


def test_a_cited_reference_that_was_never_staged():
    _has(_run(mutate=lambda t: t.replace("<Picture 2>", "<Picture 3>")), "<Picture 3> is cited but only 2")
    _has(_run(staged={"Picture": 3, "Audio": 2, "Video": 0}), "<Picture 3> is staged but never defined")


def test_dialogue_that_drifted_from_the_beats():
    _has(_run(mutate=lambda t: t.replace("Then we seal it.</d>", "Then we burn it.</d>")),
         "dialogue does not match the beats")
    _has(_run(mutate=lambda t: t.replace("(S2) speaks", "speaks")), "no (Sx) speaker label")
    _has(_run(mutate=lambda t: t.replace("</d>", "", 1)), "unbalanced")


def test_a_line_free_block_that_does_not_close_the_speech_channel():
    _has(_run("silent", mutate=lambda t: t.replace(H._NO_SPEECH, "")), "does not state that no one speaks")


def test_pipeline_vocabulary_unless_the_storyboard_uses_it():
    found = _run(mutate=lambda t: t.replace("The final shot holds",
                                            "Director's adjustment for this take: hold. The final shot holds"))
    _has(found, "pipeline vocabulary")
    seg = lambda t: t.replace("Sato looks at the screen.", "Sato looks at the segment display.")
    _has(_run(mutate=seg), "'segment'")
    assert not any("segment" in f for f in _run(mutate=seg, story_text="Sato looks at the segment display"))


def test_a_line_quoted_a_second_time_in_the_action():
    # The shot text carries the subject tags now that short names bind
    # (h3_prompt FMT 32), so the mutation targets the compiled sentence.
    found = _run(mutate=lambda t: t.replace(SHOT_1,
                                            "Rui swipes the holo-image and says seven's core is cracked."))
    _has(found, "quoted outside its <d> tag")


def test_a_music_cue_nobody_asked_for():
    _has(_run(mutate=lambda t: t.replace("non_diegetic_music:\nN/A",
                                         "non_diegetic_music:\nA restrained cinematic score.")),
         "non_diegetic_music is not N/A")
    assert not any("non_diegetic_music" in f for f in _run(
        mutate=lambda t: t.replace("non_diegetic_music:\nN/A", "non_diegetic_music:\nA cue."), music_ok=True))


def test_the_speech_carriers_the_undertow_review_found():
    old_breath = "A held, wordless beat: no one speaks and nothing new enters the frame."
    _has(_run("silent", mutate=lambda t: t.replace(SHOT_1, old_breath, 1)),
         "speech verb outside any line")
    carried = lambda t: t.replace("The preceding clip ended as Sato turns from the console",
                                  "The preceding clip ended as Jonah looks back and answers hoarsely")
    _has(_run("silent", mutate=carried), "speech verb outside any line")
    _has(_run(mutate=carried), "speech verb outside any line")


def test_a_line_attached_to_the_wrong_subject():
    found = _run(mutate=lambda t: t.replace("<Subject 2> (Helene Sato) (S2) speaks",
                                            "<Subject 1> (Helene Sato) (S2) speaks"))
    _has(found, "the line of Helene Sato is attached to <Subject 1>, which is defined as Rui Moreno")


def test_control_characters():
    _has(_run(mutate=lambda t: t + "\x85"), "C1 control characters")


def test_the_master_pass_runs_it_report_only_after_the_last_rewrite():
    import ast
    import pathlib
    src = (pathlib.Path(__file__).resolve().parents[1] / "handlers" / "blocks.py").read_text()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    i_text = body.index("prompt_text = PC.full_prompt_text(compiled)")
    i_check = body.index("h3_contract.validate(")
    i_patch = body.index('{"compiled_prompt": compiled,')
    i_resolve = body.index("positive=prompt_text")
    assert i_text < i_check < i_patch < i_resolve


def test_vendor_task_types_and_the_voice_citation():
    """A1 Changes 2-3: a placed recording is `audio reuse`, a timbre clip is
    `audio reference` and is cited at its speaker's line; `text to video` is gone."""
    rec = H.full_prompt_text(H.compile_block(**T.CASES["recorded lines"]))
    assert "[reference generation + audio reuse] " in rec
    kw = dict(T.CASES["native dialogue"])
    kw["audio_refs"] = [{"kind": "voice", "name": "Rui Moreno", "slot": 1},
                        {"kind": "voice", "name": "Helene Sato", "slot": 2}]
    kw["cast"] = [dict(c, voice="a warm tenor") if c["name"] == "Rui Moreno" else c for c in kw["cast"]]
    text = H.full_prompt_text(H.compile_block(**kw))
    assert "[reference generation + audio reference] " in text
    assert "<Subject 1> (Rui Moreno) (S1), using the warm tenor referenced from <Audio 1>, says" in text
    assert "referenced from <Audio 2>" in text
    assert C.validate(text, lines=[("Rui Moreno", "Seven's core is cracked."), ("Helene Sato", "Then we seal it.")],
                      staged={"Picture": 2, "Audio": 2, "Video": 0}, render_ms=8800) == []
    assert "text to video" not in H.full_prompt_text(H.compile_block(**{**T.CASES["native dialogue"], "mode": "t2v",
                                                                      "ref_slots": []}))


def test_the_token_estimate_is_the_documented_heuristic():
    """A12: ceil(1.25 x lexical tokens) + 8, a lexical token being a word or a
    punctuation mark."""
    assert C.token_estimate("") == 8
    assert C.token_estimate("Mara says: hi.") == 8 + 7          # Mara says : hi . = 5 -> ceil(6.25)
    assert C.token_estimate(None) == 8
    text = H.full_prompt_text(H.compile_block(**T.CASES["recorded lines"]))
    assert 150 < C.token_estimate(text) < 2000


def test_every_compile_records_its_size_before_the_block_row_is_written():
    import ast
    import pathlib
    src = (pathlib.Path(__file__).resolve().parents[1] / "handlers" / "blocks.py").read_text()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    i_tokens = body.index('compiled["tokens"] = h3_contract.token_estimate(prompt_text)')
    i_patch = body.index('{"compiled_prompt": compiled,')
    assert i_tokens < i_patch
    # outside the H3-only contract branch: LTX compiles record it too
    line = next(ln for ln in body.splitlines() if 'compiled["tokens"]' in ln)
    assert line.startswith("    compiled") and not line.startswith("        ")


# ---------------------------------------------------------------- the gate ----
# The rollout's second step (A5): each finding carries its check number, and a
# block that opts in (`contract_gate`) fails before resolve on the structural
# subset. Default off, so nothing below changes a render that did not ask.
def _base(mode, mutate=None):
    kw = {**T.CASES["native dialogue"], "mode": mode, "ref_slots": [],
          "has_end_frame": mode == "flf", "arms": {"base_envelope": True}}
    text = H.full_prompt_text(H.compile_block(**kw))
    return mutate(text) if mutate else text


LINES = [(d["speaker"], d["line"]) for b in T._beats() for d in b["dialogue"]]


def _found(text, mode, **over):
    args = dict(mode=mode, lines=LINES, render_ms=8800,
                staged={"Picture": {"t2v": 0, "i2v": 1, "flf": 2, "r2v": 2, None: 2}[mode]})
    args.update(over)
    return C.findings(text, **args)


def _nums(found):
    return {n for n, _s in found}


def test_findings_are_numbered_and_validate_is_their_sentences():
    text = H.full_prompt_text(H.compile_block(**T.CASES["native dialogue"])).replace(
        "[Shot 2]", "[Shot 3]")
    found = _found(text, "r2v")
    assert all(isinstance(n, int) and isinstance(s, str) for n, s in found)
    assert 3 in _nums(found)
    assert [s for _n, s in found] == C.validate(text, mode="r2v", lines=LINES, render_ms=8800,
                                                staged={"Picture": 2})


@pytest.mark.parametrize("case", sorted(T.CASES))
def test_every_current_block_shape_passes_the_gate(case):
    kw = T.CASES[case]
    text = H.full_prompt_text(H.compile_block(**kw))
    lines = [(d["speaker"], d["line"]) for b in kw["beats"] for d in b.get("dialogue") or []]
    pics = sum(1 for s in kw["ref_slots"] if s["kind"] in ("character", "chain", "chain_cut"))
    locked = kw.get("audio_mode") == "locked"
    found = C.findings(text, mode="r2v", lines=lines, render_ms=kw["render_ms"], locked=locked,
                       locked_kind=kw.get("locked_kind", "music"),
                       staged={"Picture": pics, "Video": 0,
                               "Audio": 1 if locked else len(kw.get("audio_refs") or [])})
    assert found == [] and C.gate(found) == []


@pytest.mark.parametrize("mode", ["t2v", "i2v", "flf"])
def test_the_base_envelope_passes_the_gate(mode):
    assert _found(_base(mode), mode) == []


def test_the_alignment_line_is_checked_per_mode():
    i2v = _base("i2v")
    bare = i2v.split("\n\n", 1)[1]
    _has(C.gate(_found(bare, "i2v")), "does not open with the vendor's I2VA line")
    _has(C.gate(_found(i2v.replace("\n\n", "\n", 1), "i2v")), "exactly one blank line")
    _has(C.gate(_found("For the target video, now.\n\n" + bare, "t2v")),
         "a t2v prompt carries text before its first field")
    flf = _base("flf")
    _has(C.gate(_found(bare, "flf")), "does not open with the vendor's FL2VA alignment line")
    _has(C.gate(_found(flf.replace("(from Shot 2)", "(from Shot 3)"), "flf")),
         "lands Picture 2 on Shot 3, but the final shot is [Shot 2]")
    _has(C.gate(_found(flf.replace("8.80-second", "9.99-second"), "flf")),
         "puts Picture 2 at 9.99 s, but the render is 8.80 s")
    # with no mode given, stray text before the fields is still named
    _has([s for _n, s in _found("hello there\n\n" + bare, None)], "is not a vendor alignment line")
    assert 2 not in _nums(_found(i2v, None)) and 2 not in _nums(_found(flf, None))


def test_a_line_glued_in_front_of_the_six_sections_is_named():
    """What a default patch sends: the FL2VA line, then the parent's r2v envelope.
    Judged as the reference-mode prompt it is, the check names the glued line and
    the stamps that belong to the whole block rather than the window."""
    six = H.full_prompt_text(H.compile_block(**T.CASES["native dialogue"]))
    found = _found(H.flf_alignment_line(4400) + "\n\n" + six, "flf", render_ms=4400)
    _has([s for _n, s in found], "a reference-mode prompt carries text before its first field")
    _has([s for _n, s in found], "past the 4400 ms render")
    assert 18 in _nums(found)


def test_a_reference_envelope_on_an_fl2va_block_is_reported_not_gated():
    six = H.full_prompt_text(H.compile_block(
        **{**T.CASES["native dialogue"], "mode": "i2v", "ref_slots": []}))
    found = _found(six, "i2v")
    _has([s for _n, s in found], "compiled to the reference-mode envelope")
    _has([s for _n, s in found], "<Picture 1> is staged but never defined")   # follows from it
    assert C.gate(found) == []
    assert 18 not in _nums(_found(six, "r2v"))


def test_the_base_close_never_points_at_defined_subjects():
    text = _base("t2v", lambda t: t.replace("are Rui Moreno and Helene Sato",
                                            "are the defined subjects"))
    found = _found(text, "t2v")
    assert _nums(found) == {17}
    assert C.gate(found) == []                               # a warning, not a gate


def test_the_gate_keeps_only_the_structural_checks():
    six = H.full_prompt_text(H.compile_block(**T.CASES["native dialogue"]))
    text = six.replace("[Shot 2]", "[Shot 3]").replace(
        "Sato looks at the screen.", "Sato looks at the segment display.")
    found = _found(text, "r2v")
    assert {3, 9} <= _nums(found)
    gated = C.gate(found)
    assert gated and all("segment" not in s for s in gated)
    assert C.GATED == {1, 2, 3, 5, 7, 10, 16}


def test_the_master_pass_gates_the_compilers_own_text_before_resolve():
    import ast
    import pathlib
    import handlers.blocks as B
    src = (pathlib.Path(__file__).resolve().parents[1] / "handlers" / "blocks.py").read_text()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    i_gate = body.index("h3_contract.findings(PC.full_prompt_text(compiled), **_cargs)")
    i_note = body.index('extra = (params.get("prompt_extra") or "").strip()')
    i_check = body.index("h3_contract.validate(prompt_text, **_cargs)")
    i_raise = body.index("if _gated:")
    i_patch = body.index('{"compiled_prompt": compiled,')
    i_resolve = body.index("positive=prompt_text")
    assert i_gate < i_note < i_check < i_raise < i_patch < i_resolve
    assert 'params.get("contract_gate") and PC is h3_prompt' in body
    assert "contract_gate" in B._BLOCK_FLAGS


def test_a_patch_is_gated_only_on_the_window_it_compiled(monkeypatch):
    import handlers.blocks as B
    monkeypatch.setattr(B, "log", lambda m: None)
    kw = {**T.CASES["native dialogue"], "mode": "flf", "ref_slots": [], "render_ms": 4400,
          "warmup_ms": 0, "has_end_frame": True, "arms": {"base_envelope": True},
          "beats": H.window_beats(T._beats(), 3000, 7400)}
    good = H.full_prompt_text(H.compile_block(**kw))
    bad = good.replace("[Shot 2]", "[Shot 3]")
    lines = [("Helene Sato", "Then we seal it.")]
    gate_on = {"idx": 1, "params": {"contract_gate": True}}
    B._patch_contract(gate_on, {}, good, [], 4400, lines)                  # clean: passes
    with pytest.raises(ValueError, match="contract gate"):
        B._patch_contract(gate_on, {}, bad, [], 4400, lines)
    B._patch_contract({"idx": 1, "params": {}}, {}, bad, [], 4400, lines)  # gate off: logged only
    B._patch_contract(gate_on, {}, bad, [], 4400, None)                    # default path: logged
    with pytest.raises(ValueError):                                        # the flag on the job
        B._patch_contract({"idx": 1, "params": {}}, {"contract_gate": True}, bad, [], 4400, lines)
    B._patch_contract(gate_on, {"prompt": "my own words"}, "my own words", [], 4400, lines)
