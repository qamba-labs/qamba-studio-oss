"""The fl2va checkpoint's own format for t2v / i2v / flf blocks, and a patch that
compiles its own window (research/maestro2/director-prompting.md A4), behind the
`base_envelope` prompt arm.

Today every mode compiles the six reference-mode sections, and a patch sends its
parent block's r2v envelope with the FL2VA line glued on — `<Picture N>` and
`<Audio N>` labels nothing staged, and shot stamps on the whole block's clock. The
arm is off by default, so the default output is byte-identical; these pin both.
"""
import ast
import pathlib
import re

import pytest

import h3_contract as C
import h3_prompt as H
import handlers.blocks as B
import test_no_bookkeeping as T

ARM = {"base_envelope": True}
WORKER = pathlib.Path(__file__).resolve().parents[1]


def _kw(mode, **over):
    kw = dict(T.CASES["native dialogue"])
    kw.update(mode=mode, ref_slots=[], arms=ARM)
    if mode == "flf":
        kw["has_end_frame"] = True
    kw.update(over)
    return kw


def _text(mode, **over):
    return H.full_prompt_text(H.compile_block(**_kw(mode, **over)))


def _lines(beats):
    return [(d["speaker"], d["line"]) for b in beats for d in b.get("dialogue") or []]


# ---------------------------------------------------------------- the envelope --
def test_i2v_is_alignment_plus_three_fields():
    t = _text("i2v")
    head, rest = t.split("\n\n", 1)
    assert head == H.I2V_ALIGNMENT
    assert H.I2V_ALIGNMENT == ("For the target video, at 0.00 seconds into the target "
                               "video, <Picture 1> (from [Shot 1]) is fully referenced.")
    assert rest.startswith("integrated_multimodal_description: [Shot 1] ")
    assert C.split_fields(t)[1] == list(C.BASE)


def test_flf_alignment_first_line_and_last_shot_number():
    kw = _kw("flf")
    t = H.full_prompt_text(H.compile_block(**kw))
    first, blank, fields = t.split("\n", 2)
    assert first == H.flf_alignment_line(kw["render_ms"], first_shot=1,
                                         last_shot=len(kw["beats"]))
    assert "Picture 2 (from Shot 2) aligns with the 8.80-second mark" in first
    assert blank == "" and fields.startswith("integrated_multimodal_description: [Shot 1] ")
    # the final shot lands on the closing frame rather than holding what it reached
    assert "The final shot arrives at Picture 2's framing" in t
    assert "holds its composition steady" not in t


def test_t2v_has_no_alignment_line():
    assert _text("t2v").startswith("integrated_multimodal_description: [Shot 1] ")


@pytest.mark.parametrize("mode", ["t2v", "i2v", "flf"])
def test_base_modes_have_no_subject_definitions(mode):
    c = H.compile_block(**_kw(mode))
    assert (c["subject_definitions"], c["summary"], c["retention_analysis"]) == (None, None, None)
    t = H.full_prompt_text(c)
    for label in ("subject_definitions:", "summary:", "retention_analysis:", "detailed_description:"):
        assert label not in t
    # nothing addresses a reference slot the fl2va checkpoint was never handed
    assert not re.search(r"<(?:Subject|Audio|Video) \d+>", t)
    assert C.validate(t, lines=_lines(_kw(mode)["beats"]),
                      staged={"Picture": {"t2v": 0, "i2v": 1, "flf": 2}[mode]},
                      render_ms=8800) == []


@pytest.mark.parametrize("mode", ["t2v", "i2v", "flf"])
def test_base_modes_keep_the_cast_close(mode):
    t = _text(mode)
    assert ("The only people anywhere in the target video are Rui Moreno and Helene Sato — "
            "no other person, figure, silhouette or passer-by appears in any shot.") in t
    assert "defined subjects" not in t


def test_a_person_the_first_shot_names_is_not_introduced_twice():
    beats = [dict(b) for b in T._beats()]
    beats[0]["action"] = "Rui Moreno swipes the holo-image toward Sato"
    t = _text("t2v", beats=beats)
    assert "Rui Moreno — a young man in a navy jacket — swipes" in t
    assert "Rui Moreno — a young man in a navy jacket — is in the scene" not in t
    # nobody present loses their look: the first shot says only "Sato"
    assert "Helene Sato — a woman in a grey suit — is in the scene." in t


def test_the_trigger_goes_inside_shot_1():
    t = _text("i2v", lora_triggers=["hmmotion"])
    assert "integrated_multimodal_description: [Shot 1] hmmotion, " in t
    assert H.with_triggers(t, ["hmmotion"]) == t


def test_the_default_compile_is_untouched():
    """The arm is off by default: every mode compiles the six sections as before,
    and r2v ignores the arm altogether."""
    for mode in ("t2v", "i2v", "flf"):
        kw = _kw(mode)
        kw.pop("arms")
        c = H.compile_block(**kw)
        assert "alignment" not in c
        assert H.full_prompt_text(c).startswith("subject_definitions:\n")
    kw = dict(T.CASES["native dialogue"])
    assert H.full_prompt_text(H.compile_block(**kw)) == \
        H.full_prompt_text(H.compile_block(**{**kw, "arms": ARM}))


def test_full_prompt_text_prints_the_alignment_line_only_for_the_base_form():
    base = {"alignment": "LINE", "subject_definitions": None, "description": "[Shot 1] x",
            "soundscape": "s", "music": "N/A"}
    assert H.full_prompt_text(base).startswith("LINE\n\nintegrated_multimodal_description: ")
    assert H.full_prompt_text({**base, "alignment": ""}).startswith(
        "integrated_multimodal_description: ")


# ----------------------------------------------------------------- the patch ----
def test_window_beats_clips_rebases_and_keeps_whole_lines():
    beats = T._beats()
    w = H.window_beats(beats, 3000, 7400)
    assert [(b["start_ms"], b["duration_ms"]) for b in w] == [(0, 1400), (1400, 3000)]
    assert [d["line"] for b in w for d in b["dialogue"]] == ["Then we seal it."]
    assert H.window_beats(beats, 9000, 9500) == []
    # a line the window's edge cuts is not asked for: the take's own sound keeps it
    a, z = H.native_line_onsets(beats[1]["dialogue"])[0]
    cut = H.window_beats(beats, 4400, 4400 + (a + z) // 2)
    assert [d["line"] for b in cut for d in b["dialogue"]] == []
    assert beats[0]["start_ms"] == 0 and beats[0]["dialogue"]      # the input is not mutated


CAST = [{"id": "c1", "name": "Rui Moreno", "identity_line": "a young man in a navy jacket"},
        {"id": "c2", "name": "Helene Sato", "identity_line": "a woman in a grey suit"}]
DB_BEATS = [{"id": "b1", "duration_ms": 4400, "action": "Rui swipes the holo-image toward Sato",
             "camera": "a medium shot", "meta": {"cast": ["Rui Moreno", "Helene Sato"]},
             "dialogue": [{"speaker_id": "c1", "line": "Seven's core is cracked."}]},
            {"id": "b2", "duration_ms": 4400, "action": "Sato looks at the screen",
             "camera": "a close-up", "meta": {"cast": ["Helene Sato"]},
             "dialogue": [{"speaker_id": "c2", "line": "Then we seal it."}]}]
PROJECT = {"id": "p", "medium": "film", "style": "cinematic", "aspect": "16:9"}


def _window(monkeypatch, block_params, payload, g_in=3000, g_out=7400):
    monkeypatch.setattr(B, "_props_for_scenes", lambda *a, **k: [])
    monkeypatch.setattr(B, "_bible_people", lambda pid: [])
    block = {"idx": 3, "params": block_params}
    return B._patch_window(block, payload, PROJECT, {"brief": {}}, [], DB_BEATS, CAST,
                           {"name": "Tidewall control room"}, g_in, g_out, None)


def test_patch_prompt_is_local(monkeypatch):
    c, lines = _window(monkeypatch, {"prompt_arms": ARM}, {})
    assert lines == [("Helene Sato", "Then we seal it.")]
    t = H.full_prompt_text(c)
    assert t.startswith(H.flf_alignment_line(4400, first_shot=1, last_shot=2) + "\n\n")
    assert "<Picture 3>" not in t and "<Audio" not in t and "<Subject" not in t
    stamps = [(int(m) * 60 + int(s)) * 1000 + int(ms)
              for m, s, ms in re.findall(r"\[Shot \d+\] At (\d\d):(\d\d)\.(\d{3})", t)]
    assert stamps and all(x < 4400 for x in stamps)
    # only the line wholly inside the window is asked of a mouth
    assert "Then we seal it." in t and "Seven's core is cracked." not in t
    assert C.validate(t, lines=[("Helene Sato", "Then we seal it.")],
                      staged={"Picture": 2}, render_ms=4400) == []


def test_the_patch_window_is_the_arms_and_a_persons_prompt_wins(monkeypatch):
    assert _window(monkeypatch, {}, {}) == (None, [])                     # arm off: as before
    assert _window(monkeypatch, {}, {"prompt_arms": ARM})[0] is not None  # asked for on the job
    assert _window(monkeypatch, {"prompt_arms": ARM}, {"prompt": "my own words"}) == (None, [])
    assert _window(monkeypatch, {"prompt_arms": ARM}, {}, 9000, 9500) == (None, [])


def test_the_compiler_cast_matches_the_master_pass_rule():
    rows = [{"id": "a", "name": "Zara Voss", "identity_line": "base look"},
            {"id": "b", "name": "Zara Voss — courier rig", "identity_line": "courier rig look",
             "doc": {"voice": "low"}},
            {"id": "c", "name": "Omar", "summary": "a tall man"}]
    assert B._compiler_cast(rows) == [
        {"name": "Zara Voss", "identity_line": "courier rig look", "voice": "low", "singer": False},
        {"name": "Omar", "identity_line": "a tall man", "voice": None, "singer": False}]


def test_the_handler_sends_the_window_behind_the_arm():
    src = (WORKER / "handlers" / "blocks.py").read_text(encoding="utf-8")
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_patch_flf")
    body = ast.get_source_segment(src, fn)
    i_win = body.index("window, window_lines = _patch_window(")
    i_align = body.index("body = h3_prompt.flf_alignment_line(g_out - g_in)")
    i_use = body.index("body = h3_prompt.full_prompt_text(window)")
    i_check = body.index("_patch_contract(")
    i_resolve = body.index("positive=body")
    assert i_win < i_align < i_use < i_check < i_resolve
    # a stored base-envelope prompt's own alignment line is dropped, not doubled
    assert 'h3_prompt.full_prompt_text({**cp, "alignment": None})' in body
