"""What H3 reads is the scene, never the pipeline (research/maestro2/
director-prompting.md A2).

H3 performs prose it cannot place: "...the next segment is it" was heard on 4 of
8 clean Undertow eval bases, and EXTRA_SPEECH / UNSCRIPTED_SPEECH are the most
frequent audio findings. So no compiled field may carry the pipeline's own
vocabulary ("segment", "the next block"), render
meta ("finish completely, well before the target video ends"), or a label
addressed to nobody ("Director's adjustment for this take:").

Set difference, Maestro's rule: a word the storyboard's own beat, camera or sound
text uses is the scene's, and may appear.
"""
import ast
import pathlib
import re

import pytest

import h3_prompt as H

WORKER = pathlib.Path(__file__).resolve().parents[1]

CAST = [{"name": "Rui Moreno", "identity_line": "a young man in a navy jacket"},
        {"name": "Helene Sato", "identity_line": "a woman in a grey suit"}]
FACES = [{"kind": "character", "name": "Rui Moreno", "slot": 1},
         {"kind": "character", "name": "Helene Sato", "slot": 2}]


def _beats(dialogue=True):
    return [{"action": "Rui swipes the holo-image toward Sato", "camera": "a medium shot",
             "start_ms": 0, "duration_ms": 4400, "cast_names": ["Rui Moreno", "Helene Sato"],
             "meta": {"cast": ["Rui Moreno", "Helene Sato"]},
             "dialogue": [{"speaker": "Rui Moreno", "line": "Seven's core is cracked."}]
             if dialogue else []},
            {"action": "Sato looks at the screen", "camera": "a close-up",
             "start_ms": 4400, "duration_ms": 4400, "cast_names": ["Helene Sato"],
             "meta": {"cast": ["Helene Sato"]},
             "dialogue": [{"speaker": "Helene Sato", "line": "Then we seal it."}]
             if dialogue else []}]


def _kw(**over):
    kw = dict(render_ms=8800, warmup_ms=500, aspect="16:9", style="cinematic", medium="film",
              beats=_beats(), cast=CAST, environment={"name": "Tidewall control room"},
              mode="r2v", ref_slots=list(FACES), prev_closing="Sato turns from the console")
    kw.update(over)
    return kw


LINE_REFS = [{"kind": "line", "name": "Rui Moreno", "slot": 1, "order": 1, "at_ms": 700,
              "dur_ms": 2000, "text": "Seven's core is cracked.", "shot_idx": 1},
             {"kind": "line", "name": "Helene Sato", "slot": 2, "order": 2, "at_ms": 300,
              "dur_ms": 1500, "text": "Then we seal it.", "shot_idx": 2}]

CASES = {
    "native dialogue": _kw(),
    "recorded lines": _kw(audio_refs=LINE_REFS),
    "chained, continuing": _kw(ref_slots=[{"kind": "chain", "slot": 1},
                                          *({**f, "slot": f["slot"] + 1} for f in FACES)]),
    "chained, cutting": _kw(ref_slots=[{"kind": "chain_cut", "slot": 1},
                                       *({**f, "slot": f["slot"] + 1} for f in FACES)]),
    "locked dialogue": _kw(audio_mode="locked", locked_kind="dialogue"),
    "silent": _kw(beats=_beats(dialogue=False)),
}

# "storyboard" is deliberately NOT here: a staged segment sheet is described as
# a storyboard picture, which is the scene's reference, not pipeline talk.
BANNED = [r"\bsegment", r"Director's adjustment", r"finish completely",
          r"\bthe next (?:block|segment|clip)\b"]


def _scene_words(kw):
    return " ".join(f"{b.get('action', '')} {b.get('camera', '')} {b.get('sfx', '')}"
                    for b in kw["beats"]).lower()


@pytest.mark.parametrize("name", sorted(CASES))
def test_no_bookkeeping_words(name):
    kw = CASES[name]
    out = H.compile_block(**kw)
    own = _scene_words(kw)
    for key, value in out.items():
        if not isinstance(value, str):
            continue
        for pat in BANNED:
            m = re.search(pat, value, re.I)
            if m and m.group(0).lower() not in own:
                raise AssertionError(f"{name}: {key} carries {m.group(0)!r}: "
                                     f"...{value[max(0, m.start() - 80):m.end() + 40]}...")


def test_the_closing_is_a_state_not_render_timing():
    d = H.compile_block(**_kw())["description"]
    assert "The final shot holds its composition steady through the last frame." in d
    assert "early enough in its shot" not in d
    # each final-shot line still carries its own timing
    assert "within the first half of the shot" in d
    rec = H.compile_block(**_kw(audio_refs=LINE_REFS))["description"]
    assert "finishing the complete line by about" in rec


def test_a_retake_note_is_a_plain_sentence():
    src = (WORKER / "handlers" / "blocks.py").read_text(encoding="utf-8")
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    literals = [n.value for n in ast.walk(fn)
                if isinstance(n, ast.Constant) and isinstance(n.value, str)]
    assert not any("Director's adjustment" in s for s in literals)
    assert 'compiled[key] = f"{compiled.get(key, \'\')}\\n{h3_prompt._sentence(extra)}"' in body
    assert H._sentence("Place Auntie Pim at the parapet ledge") == \
        "Place Auntie Pim at the parapet ledge."
