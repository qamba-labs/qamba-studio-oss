"""A block ends on its OWN final state and never previews the next block (FMT 24).

The compiler used to end a chained block "framed exactly on" the NEXT block's
first action. Measured on Undertow EP01 (2026-09-24), that cost three ways:
- b29 casts and stages Jonah alone, b30 opens on "Mira watches Jonah gather his
  gear", and b29's take ended on an invented long-haired woman whom b30, chained
  from that frame, kept beside the real Mira for its whole length;
- the next block then performed the previewed action again;
- H3 spoke the sentence — "…the next segment is it" on 4 of 8 clean eval bases.
Maestro's rule (research/maestro2/director-prompting.md §6.5): a window ends
on a state and never on a later window's events."""
import ast
import pathlib

import h3_prompt

NEXT = "Mira watches Jonah gather his gear and answers flatly."


def _compile(**kw):
    beats = [{"start_ms": 0, "duration_ms": 4000, "camera": "A static medium shot.",
              "action": "Jonah coils the rope and looks up at the storm wall.",
              "dialogue": [], "sfx": "wind", "meta": {"cast": ["Jonah Okafor"]}}]
    cast = [{"name": "Jonah Okafor", "identity_line": "a tall man in a yellow slicker"}]
    return h3_prompt.compile_block(
        render_ms=4000, warmup_ms=0, aspect="16:9", style="cinematic", medium="film",
        beats=beats, cast=cast, environment={"name": "Seawall"}, mode="r2v",
        ref_slots=[{"kind": "character", "name": "Jonah Okafor", "slot": 1}], **kw)


def test_the_next_blocks_action_never_reaches_the_prompt():
    out = _compile(next_opening=NEXT)
    text = h3_prompt.full_prompt_text(out)
    assert "Mira" not in text and "answers flatly" not in text
    assert "next segment" not in text
    assert "The final shot holds its composition steady through the last frame." in text
    assert out == _compile()          # accepted, and ignored


def test_master_pass_no_longer_asks_what_the_next_block_opens_on():
    src = pathlib.Path("handlers/blocks.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    names = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
    kw = {k.arg for n in ast.walk(tree) if isinstance(n, ast.Call) for k in n.keywords}
    assert "_next_opening" not in names and "next_opening" not in kw
