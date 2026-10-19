"""A prop sheet is staged only where the block's shots name the prop.

Measured on Undertow (2026-09-24): every block of a scene staged the scene's
first two prop sheets, and H3 cut away to a sheet the shot never asked for —
grey studio backdrop and all (b21 is one close-up of Jonah and cut to Mira's
wrist console on grey; b22, an insert of the console, cut to Jonah's compass
on grey). 89 of the episode's 132 staged prop references named no shot of
their block."""
import handlers.blocks as B
from tests.test_ref_plan_recompute import _asset, _beat, _fixture


def test_the_head_noun_names_a_prop_and_owners_do_not():
    assert B.prop_named("Mira's wrist console", "an insert close-up of Mira's wrist console")
    assert B.prop_named("Mira's wrist console", "the console's amber bar shrinks")
    assert not B.prop_named("Mira's wrist console", "Mira turns her wrist")      # one word, not the head
    assert not B.prop_named("Jonah's brass compass", "a close-up on Jonah as he answers")
    assert not B.prop_named("Pylon Seven cradle", "rain lashes Pylon Seven")      # 'pylon' is everywhere
    assert B.prop_named("Pylon Seven cradle", "she seats the Lodestar in the cradle")
    assert B.prop_named("Lab door stencil", "the stenciled lab door swings open")  # prefix
    assert B.prop_named("The Lodestar", "Jonah lifts the Lodestar")


def test_a_readable_is_named_by_any_distinctive_word():
    assert B.prop_named("Lab door stencil", "Mira shoulders the lab door", readable=True)
    assert not B.prop_named("Lab door stencil", "Mira shoulders the lab door")


def _prop(pid, name, reads=None):
    return {"id": pid, "name": name, "kind": "prop", "identity_line": name,
            "doc": {"scenes": ["OBSERVATORY"], **({"reads": reads} if reads else {})}}


def _plan(monkeypatch, action):
    entries = [{"id": "mira", "name": "Mira", "kind": "character", "doc": {}},
               {"id": "env1", "name": "Observatory", "kind": "environment", "doc": {}},
               _prop("compass", "Jonah's brass compass"),
               _prop("console", "Mira's wrist console")]
    assets = [_asset("mira", "turnaround"), _asset("env1", "master"),
              _asset("compass", "ref"), _asset("console", "ref")]
    beat = _beat("bt1", ["Mira"])
    beat["action"] = action
    block, ctx = _fixture(monkeypatch, cast_ids=["mira"], entries=entries,
                          assets=assets, beats=[beat])
    return [r.get("label") for r in B.ref_plan_for(block, ctx)
            if r.get("purpose") == "look" and r.get("role") == "prop"]


def test_a_block_stages_only_the_props_its_shots_name(monkeypatch):
    assert _plan(monkeypatch, "Mira holds out her wrist console; the bar shrinks") == \
        ["Mira's wrist console"]
    assert _plan(monkeypatch, "Mira looks up from the regulator") == []


# ── the prose half: the prompt's prop line (and the reviewer's contract) ───────
# The staged sheets were pruned and the compiled prompt still said "the story's
# designed hand props in this segment: Jonah's brass compass (…); Mira's wrist
# console (…)" — b22's unchained re-render then cut to a two-second insert of the
# compass, an object no shot of the block mentions (2026-09-24).

def _rows(monkeypatch, rows):
    monkeypatch.setattr(B.sb, "get", lambda path: [dict(r) for r in rows])


def test_the_prop_line_lists_only_the_props_the_shots_name(monkeypatch):
    _rows(monkeypatch, [_prop("compass", "Jonah's brass compass"),
                        _prop("console", "Mira's wrist console")])
    text = B._shot_text([{"camera": "an insert close-up of Mira's wrist console",
                          "action": "Mira holds out her forearm as she explains the countdown",
                          "dialogue": [{"speaker": "Mira", "line": "Seven's core cracked."}]}])
    assert [p["name"] for p in B._props_for_scenes("p1", ["OBSERVATORY"], text=text)] == \
        ["Mira's wrist console"]


def test_without_shot_text_the_scene_list_is_unchanged(monkeypatch):
    # Callers that do not know the block (none today) keep the old scene rule.
    _rows(monkeypatch, [_prop("compass", "Jonah's brass compass"),
                        _prop("console", "Mira's wrist console")])
    assert len(B._props_for_scenes("p1", ["OBSERVATORY"])) == 2


def test_a_readable_keeps_its_text_when_any_distinctive_word_is_named(monkeypatch):
    _rows(monkeypatch, [_prop("stencil", "Lab door stencil", reads="OKAFOR HARMONICS")])
    out = B._props_for_scenes("p1", ["OBSERVATORY"], text=B._shot_text(
        [{"camera": "a wide shot", "action": "Mira shoulders the lab door open"}]))
    assert out and 'it reads "OKAFOR HARMONICS"' in out[0]["look"]
    assert B._props_for_scenes("p1", ["OBSERVATORY"], text=B._shot_text(
        [{"action": "they wade toward the vault"}])) == []


def test_shot_text_reads_camera_action_and_spoken_lines():
    t = B._shot_text([{"camera": "a close-up", "action": "Jonah looks up",
                       "dialogue": [{"line": "Huh."}, {"line": None}]}, None, {}])
    assert "a close-up" in t and "Jonah looks up" in t and "Huh." in t


def test_every_caller_that_knows_the_block_passes_its_shot_text():
    # The render's prompt and the judge's contract must list the same objects;
    # a caller that forgot `text=` would quietly go back to the whole scene.
    import ast
    import pathlib
    root = pathlib.Path(B.__file__).resolve().parent.parent
    calls = 0
    for rel in ("handlers/blocks.py",):
        tree = ast.parse((root / rel).read_text())
        for node in ast.walk(tree):
            if (isinstance(node, ast.Call) and getattr(node.func, "id", None) == "_props_for_scenes"):
                calls += 1
                assert any(k.arg == "text" for k in node.keywords), f"{rel}:{node.lineno} passes no text="
    # the master pass and a patch's own window (A4); the closed build's
    # reviewer adds two more, and it is not part of this one
    assert calls == 2
