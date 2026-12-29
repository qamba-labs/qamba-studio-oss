"""A SEGMENT STORYBOARD: one block's shots as one numbered contact sheet.

The block twin of a per-beat panel, staged whole as a single `<Picture N>`.
Per-beat panels lose on a block two ways at once, both measured on Rei E3
MEMORY_CAPTURE b13 (four shots, minimax-h3-pdd, 2026-09-01):

  * COVERAGE — `budget_refs` allows TWO panels per block, so a four-shot block
    composed shots 1 and 2 and handed shots 3 and 4 nothing.
  * CONSISTENCY — separate renders drift. Those four came back as four
    different cities at three times of day, one in daylight with the wrong
    cast, and two of them rode into the render as "framing intended".

One sheet is one picture, one grade, every shot, for one slot instead of two:

    hue spread   95.6deg -> 4.4deg     (22x tighter)
    saturation   172.1   -> 9.9        (17x tighter)
    luma corr    +0.142  -> +0.086     (still four different shots — the row
                                        that makes the other two honest)

The grammar is adapted from amao2001's published minimax_h3_r2v_story_board
workflow. Everything below pins a sentence that workflow proves load-bearing,
or a way the sheet could silently stop being read as N chronological shots.
"""
import h3_prompt as H
import image_prompt as IP

CAST = [{"name": "Astronaut Rei", "identity_line": "a woman in an orange suit"},
        {"name": "Villian Rei", "identity_line": "a woman in a black coat"}]


def beat(action, camera="a medium shot at eye level", roster=None, i=0):
    return {"action": action, "camera": camera, "duration_ms": 3000,
            "start_ms": i * 3000, "dialogue": [],
            "meta": {"cast": roster or ["Astronaut Rei"]}}


BEATS = [beat("Astronaut Rei stands alone on the wet street.",
              "an extreme wide establishing shot at eye level", i=0),
         beat("Villian Rei steps through the tear.",
              "a low-angle medium-wide shot", ["Astronaut Rei", "Villian Rei"], i=1),
         beat("Astronaut Rei locks her arms wide.",
              "a clean locked medium-wide frontal shot", ["Astronaut Rei", "Villian Rei"], i=2),
         beat("The debris surges into Villian Rei.",
              "a wide side-on shot at waist height", ["Astronaut Rei", "Villian Rei"], i=3)]

SHEET = {"kind": "block_sheet", "slot": 1, "panels": 4,
         "shot_idxs": [1, 2, 3, 4], "role": "storyboard"}


def block(ref_slots, beats=None):
    beats = beats or BEATS
    return H.compile_block(
        render_ms=sum(b["duration_ms"] for b in beats), warmup_ms=0,
        aspect="16:9", style="Anime (2D)", medium="film", beats=beats,
        cast=CAST, environment={"name": "Rain Street"}, mode="r2v",
        ref_slots=ref_slots)


def sheet_block():
    return block([SHEET,
                  {"kind": "character", "name": "Astronaut Rei", "slot": 2},
                  {"kind": "character", "name": "Villian Rei", "slot": 3}])


# ── the definition ───────────────────────────────────────────────────────────

def test_the_sheet_is_declared_in_the_vendors_own_storyboard_grammar():
    """h3_official_ref_mode.md §2.2: "<Picture 3> is a storyboard reference for
    [Shot 1] and [Shot 2], defining their viewpoint, subject placement, and
    shot order." One picture mapped to several shots is the documented use."""
    defs = sheet_block()["subject_definitions"]
    assert ("<Picture 1> is the storyboard reference for [Shot 1] through [Shot 4], "
            "defining their viewpoint, subject placement, and shot order") in defs


def test_the_definition_maps_every_panel_to_its_shot():
    """"H3 reads the whole grid as one reference image, so the text has to set
    the order": a per-panel map followed 13-14 of 16 panels where a one-line
    prompt followed 2-3."""
    defs = sheet_block()["subject_definitions"]
    assert "one sheet of four numbered panels" in defs
    assert "panel 1 for [Shot 1] through panel 4 for [Shot 4]" in defs
    assert "read left-to-right then top-to-bottom" in defs


def test_the_sheet_is_a_shot_plan_and_each_shot_is_full_screen():
    """Stated in the positive: what the target video IS. The grid itself is
    disclaimed once, terminally (below)."""
    defs = sheet_block()["subject_definitions"]
    assert "each shot of the target video is a full-screen shot framed like its own panel" in defs


def test_the_people_are_taken_from_their_own_sheets_not_from_the_board():
    """The board used to be declared the "character, costume, location and
    lighting reference". Composed from separately drawn panels it carries
    whatever each one drifted to — on one anime episode the exterior
    panels were painterly and half-3D beside cel-anime character sheets, and
    the take followed the panels."""
    defs = sheet_block()["subject_definitions"]
    assert "character, costume" not in defs
    assert ("The look of <Subject 1> and <Subject 2> comes from their own "
            "reference sheets, and the rendering style from this description.") in defs


def test_the_panel_count_comes_from_the_PICTURE_not_the_block():
    """A block re-planned to fewer shots keeps a sheet drawn for the old ones.
    The compiler describes the picture that is staged, not the plan."""
    out = block([{**SHEET, "panels": 6, "shot_idxs": [1, 2, 3, 4, 5, 6]}])
    assert "one sheet of six numbered panels" in out["subject_definitions"]
    assert "[Shot 1] through [Shot 6]" in out["subject_definitions"]


def test_a_two_shot_sheet_reads_naturally():
    out = block([{**SHEET, "panels": 2, "shot_idxs": [1, 2]}], beats=BEATS[:2])
    defs = out["subject_definitions"]
    assert "storyboard reference for [Shot 1] and [Shot 2], defining their" in defs
    assert "panel 1 for [Shot 1] and panel 2 for [Shot 2]" in defs


def test_a_blank_panel_is_named_and_its_shot_is_not_bound_to_it():
    """A shot with no panel is a BLACK cell so the numbering stays 1:1 with the
    shots. Told to cut to it, the shot is told to cut to a black frame."""
    out = block([{**SHEET, "panels": 3, "shot_idxs": [1, 3]}], beats=BEATS[:3])
    assert "Panel 2 is blank: [Shot 2] is framed as its own description states." \
        in out["subject_definitions"]
    d = out["description"]
    assert "framed like panel 2" not in d
    assert "[Shot 2] At 00:03.000, the shot cuts. " in d
    assert "framed like panel 3 of <Picture 1>" in d


# ── the binding ──────────────────────────────────────────────────────────────

def test_every_shot_names_its_own_panel():
    """The definition says the sheet holds the shot order; only this says WHICH
    panel is which shot. "Framed like", never "opens exactly on": the second
    wording is the one that puts the sheet itself on screen."""
    d = sheet_block()["description"]
    assert "begins as a full-screen shot framed like panel 1 of <Picture 1>" in d
    assert "opens exactly on panel" not in d
    for k in (2, 3, 4):
        assert f"cuts to a full-screen shot framed like panel {k} of <Picture 1>" in d


def test_the_shot_stamps_survive_the_panel_binding():
    """The panel reference REPLACES the cut sentence, so the timestamp has to
    come with it — a shot with no stamp is a shot H3 places wherever it likes."""
    d = sheet_block()["description"]
    assert "At 00:03.000, the shot cuts to a full-screen shot framed like panel 2" in d


def test_a_block_with_no_sheet_has_no_panel_binding():
    plain = block([{"kind": "character", "name": "Astronaut Rei", "slot": 1}])
    assert "panel 1 of" not in plain["description"]
    assert "the shot cuts." in plain["description"]
    assert "storyboard grid" not in plain["description"]


# ── retention ────────────────────────────────────────────────────────────────

def test_the_sheet_keeps_its_plan_and_not_its_look():
    """Order, viewpoint, distance and placement are followed; style, colour
    and the look of each person defer. Retention is the channel H3 weighs
    hardest, and "fully_preserved … palette and rendering style" is what made
    a board of drifting panels the costume reference."""
    ret = sheet_block()["retention_analysis"]
    assert "<Picture 1> (the storyboard): partially_preserved" in ret
    assert "shot order" in ret and "placement of the subjects in frame are followed" in ret
    assert "defer to the reference sheets and this description" in ret
    assert "fully_preserved - retain its" not in ret


def test_a_single_panel_uses_the_vendor_sentence_and_no_truncated_action():
    out = block([{"kind": "scene_ref", "slot": 1, "shot_idxs": [1],
                  "desc": "Troopers pour up the switchb"}])
    assert ("<Picture 1> is a storyboard reference for [Shot 1], defining its "
            "viewpoint and subject placement.") in out["subject_definitions"]
    assert "switchb" not in out["subject_definitions"]
    assert "partially_preserved" in out["retention_analysis"]
    assert "its framing is intended" not in out["subject_definitions"]


# ── the negation ─────────────────────────────────────────────────────────────

def test_the_grid_furniture_is_disclaimed_terminally():
    """The sheet is a picture OF a grid — borders, gutters, printed numbers —
    and H3 obeys a picture over a sentence. Terminal, because that is where
    this repo records H3 obeying a negation."""
    d = sheet_block()["description"]
    assert "No storyboard grid" in d
    assert "no printed panel numbers" in d
    tail = d.rsplit("\n", 1)[-1]
    assert "storyboard grid" in tail, "the disclaimer must be the LAST line"


def test_the_negation_is_absent_without_a_sheet():
    assert "No storyboard grid" not in block(
        [{"kind": "character", "name": "Astronaut Rei", "slot": 1}])["description"]


# ── the prompt that draws it ─────────────────────────────────────────────────

def spec(n=4, **kw):
    return {"kind": "block_sheet", "rows": 2, "cols": 2, "style": "Anime (2D)",
            "cast": [{"name": "Astronaut Rei", "identity": "an orange suit"}],
            "location": {"name": "Rain Street", "identity": "a wet street"},
            "refs": ["Astronaut Rei's character sheet"],
            "panels": [{"camera": b["camera"], "action": b["action"],
                        "cast": ["Astronaut Rei"]} for b in BEATS[:n]], **kw}


def test_the_sheet_prompt_asks_for_numbers():
    """The numbers are not decoration: they are what `panel k` in the video
    prompt refers to. A sheet drawn without them cannot be bound shot by
    shot."""
    p = IP.compose(spec(), family="openai")
    assert "white panel number in a solid black square" in p
    assert "counting from 1" in p


def test_the_sheet_prompt_locks_the_location_across_panels():
    """The half that separates a storyboard from a mood board — and the exact
    failure the four separate panels had (four different cities)."""
    p = IP.compose(spec(), family="openai")
    assert "The same real place in every panel" in p
    assert "4 different camera positions" in p
    assert "the same time of day in all of them" in p


def test_each_panel_leads_with_its_shot_size():
    """A shot size buried in camera prose is not obeyed — measured on a
    42-panel storyboard that came back as 42 medium two-shots. It matters MORE
    here: the sheet is the only place shots 3..N get a composition at all."""
    p = IP.compose(spec(), family="openai")
    assert "[PANEL 1]: EXTREME WIDE" in p
    assert "[PANEL 3]: MEDIUM SHOT" in p


def test_unused_cells_are_filled_black():
    """A 3-shot block on a 2x2 layout has a spare cell, and a model left to
    invent one invents a fifth shot — which then has no `[Shot N]` to bind to."""
    p = IP.compose({**spec(3), "rows": 2, "cols": 2}, family="openai")
    assert "[PANEL 4]: solid matte black, empty." in p


def test_the_grey_backdrop_is_disclaimed_for_the_sheet_too():
    """Character sheets are shot on studio grey and the sheet is drawn FROM
    them — the same leak the block compiler already guards."""
    assert "sheet artifact" in IP.compose(spec(), family="openai")


# ── the slot budget ──────────────────────────────────────────────────────────

def test_the_sheet_never_loses_its_slot_to_identity():
    """`budget_refs` claims in sections and identity is assembled first, so the
    tail it truncates is exactly the composition references — measured on Rei
    E4, where 5 of 17 blocks would have rendered with no location plate and 6
    with no panel. A sheet dropped there is not one reference lost, it is the
    block's whole composition, and it is what the per-beat panels were traded
    away for. So it claims as `deliberate`, beside a user-designated frame."""
    from handlers.blocks import PICTURE_CAP, _ref_section, budget_refs
    plan = ([{"purpose": "block_sheet", "role": "storyboard", "panels": 6}]
            + [{"purpose": "character", "role": "full_body", "name": f"c{i}"}
               for i in range(9)]
            + [{"purpose": "environment", "role": "master"}]
            + [{"purpose": "look", "role": "prop"} for _ in range(3)])
    kept = budget_refs(plan)
    assert _ref_section(plan[0]) == "deliberate"
    assert len(kept) == PICTURE_CAP
    assert kept[0]["purpose"] == "block_sheet", "the sheet must hold <Picture 1>"
    assert any(e["purpose"] == "environment" for e in kept)


def test_sheet_compose_selects_only_real_beats_columns():
    """`still_asset_id` lives in `beats.meta`, not in a column; the first
    live launch asked PostgREST for it and every board 400'd (names only
    real beats columns). Read off the migration rather than hardcoded."""
    import glob, os, re
    src = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "images.py")).read()
    m = re.search(r'f"beats\?id=in\.\(\{[^}]+\}\)&select=([a-z_,]+)"', src)
    assert m, "sheet_compose's beats select moved"
    cols = set(m.group(1).split(","))
    mig = ""
    for f in sorted(glob.glob(os.path.join(os.path.dirname(__file__), "..", "..", "supabase", "migrations", "*.sql"))):
        mig += open(f).read()
    body = re.search(r"create table (?:if not exists )?(?:public\.)?beats\s*\((.*?)\);", mig, re.S | re.I)
    assert body, "no beats table in the migrations"
    real = {ln.strip().split()[0].strip('"') for ln in body.group(1).splitlines() if ln.strip() and not ln.strip().startswith(("constraint", "primary", "unique", "foreign", "check", "--"))}
    assert cols <= real, f"select names columns beats does not have: {cols - real}"


def test_a_board_whose_panels_disagree_is_composed_and_marked():
    """The colour gate used to end the job before the board existed, and the
    block then rendered on two loose panels of the same set. One page per
    block means the page is made; whether its panels agreed is recorded."""
    import ast
    import pathlib
    import handlers.images as I
    src = pathlib.Path(I.__file__).read_text()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "compose_block_sheet")
    body = ast.get_source_segment(src, fn)
    a, b = body.index("boardsheet.coherent("), body.index("boardsheet.compose(")
    assert a < b
    between = ast.parse("if True:\n" + "\n".join(
        "    " + ln for ln in body[body.rindex("\n", 0, a) + 1:b].splitlines()[:-1]))
    assert not [n for n in ast.walk(between) if isinstance(n, (ast.Return, ast.Raise))]
    assert '"panels_agree"' in body


def test_one_storyboard_page_per_block_is_the_default():
    """A block submits its storyboard as ONE reference unless the launch says
    otherwise — two loose panels cover only a block's first two shots."""
    from handlers import blocks as B
    assert B._want_sheets({}) is True
    assert B._want_sheets({"block_sheets": False}) is False
    assert B._want_sheets({"params": {"block_sheets": False}}) is False
    assert B._want_sheets({"params": {"block_sheets": True}}) is True
    assert B._want_sheets({"block_sheets": True}) is True


def test_a_desktop_launch_without_pillow_stages_loose_panels(monkeypatch):
    """`lanes` marks a launch planned on the desktop, where the page is composed
    by the same Python. Refused there, the job would take its block with it."""
    import handlers.blocks as B
    monkeypatch.setattr(B, "_pillow_here", lambda: False)
    assert B._want_sheets({"lanes": {"master_pass": "local"}}) is False
    assert B._want_sheets({"lanes": {"master_pass": "local"}, "block_sheets": True}) is False
    # The studio's own workers carry Pillow; this check is not asked of them.
    assert B._want_sheets({}) is True
    monkeypatch.setattr(B, "_pillow_here", lambda: True)
    assert B._want_sheets({"lanes": {"master_pass": "local"}}) is True


def test_the_sheet_is_staged_first_and_bound_to_its_drawn_panels(monkeypatch):
    """`<Picture 1>` carries the weight: staged after every sheet and the plate
    a board barely steered its take, and the one published measurement of a
    board that worked on H3 staged it first. A blank cell is not a shot's
    panel."""
    from handlers import blocks as B
    monkeypatch.setattr(B.sb, "get", lambda q: [])
    monkeypatch.setattr(B.sb, "asset_by_id", lambda aid: {
        "id": aid, "meta": {"composed_from": ["p1", None, "p3"]}})
    ctx = B.RefPlanCtx(scenes=[], beats_by_id={}, entries_by_name={}, project_id="p")
    block_ = {"scene_ids": [], "beat_ids": [], "params": {"sheet_asset_id": "sheet"}}
    plan = B.ref_plan_for(block_, ctx)
    assert plan[0]["purpose"] == "block_sheet"
    assert plan[0]["panels"] == 3 and plan[0]["shot_idxs"] == [1, 3]
    late = B.ref_plan_for({**block_, "params": {"sheet_asset_id": "sheet",
                                                 "board_first": False}}, ctx)
    assert late[-1]["purpose"] == "block_sheet"


# -- one page on every render path --------------------------------------------
# Only a launch queues `sheet_compose`. A block re-rendered on its own goes
# straight to `master_pass`, so the render composes a missing page itself.

def _ensure(monkeypatch, *, block=None, params=None, payload=None, stale=False,
            panels=("p1", "p2", "p3"), compose="ok", pillow=True):
    import handlers.blocks as B
    import handlers.images as I
    calls = {"composed": 0, "patched": []}
    monkeypatch.setattr(B, "_pillow_here", lambda: pillow)
    monkeypatch.setattr(I, "block_panel_ids", lambda ids: list(panels))
    monkeypatch.setattr(I, "block_sheet_stale", lambda aid, ids: stale)

    def _compose(block_id, jid, project_id, panel_ids, **kw):
        calls["composed"] += 1
        if compose == "raise":
            raise RuntimeError("bucket unreachable")
        return None if compose == "none" else {"id": "sheet-new", "b2_key": "k"}
    monkeypatch.setattr(I, "compose_block_sheet", _compose)
    monkeypatch.setattr(B.sb, "get", lambda path: [{"params": {"model_key": "minimax-h3"}}])
    monkeypatch.setattr(B.sb, "patch", lambda path, body: calls["patched"].append(body))
    block = block or {"id": "blk", "idx": 0, "mode": "r2v", "beat_ids": ["a", "b", "c"]}
    params = {} if params is None else params
    made = B._ensure_block_sheet({"id": "job1"}, block, params, payload or {}, "proj")
    return made, calls, params, block


def test_a_render_composes_the_page_its_block_lacks(monkeypatch):
    made, calls, params, block = _ensure(monkeypatch)
    assert made is True and calls["composed"] == 1
    # On the ROW (the stored params plus the page), and on this render's copy.
    assert calls["patched"] == [{"params": {"model_key": "minimax-h3",
                                            "sheet_asset_id": "sheet-new"}}]
    assert params["sheet_asset_id"] == "sheet-new"
    assert block["params"]["sheet_asset_id"] == "sheet-new"


def test_a_current_page_is_left_alone(monkeypatch):
    made, calls, _p, _b = _ensure(monkeypatch, params={"sheet_asset_id": "sheet-old"})
    assert made is False and calls["composed"] == 0 and calls["patched"] == []


def test_a_page_made_from_older_panels_is_recomposed(monkeypatch):
    made, calls, params, _b = _ensure(monkeypatch, params={"sheet_asset_id": "sheet-old"},
                                      stale=True)
    assert made is True and params["sheet_asset_id"] == "sheet-new"


def test_no_page_for_one_shot_another_mode_or_an_opt_out(monkeypatch):
    one = {"id": "blk", "idx": 0, "mode": "r2v", "beat_ids": ["a"]}
    assert _ensure(monkeypatch, block=one)[0] is False
    flf = {"id": "blk", "idx": 0, "mode": "flf", "beat_ids": ["a", "b"]}
    assert _ensure(monkeypatch, block=flf)[0] is False
    assert _ensure(monkeypatch, params={"block_sheets": False})[0] is False
    assert _ensure(monkeypatch, payload={"block_sheets": False})[0] is False
    assert _ensure(monkeypatch, pillow=False)[0] is False


def test_a_page_that_cannot_be_composed_never_fails_the_render(monkeypatch):
    made, calls, params, _b = _ensure(monkeypatch, compose="raise")
    assert made is False and calls["patched"] == [] and "sheet_asset_id" not in params
    assert _ensure(monkeypatch, compose="none")[0] is False


def test_a_drawn_page_is_never_judged_against_the_panels(monkeypatch):
    import handlers.images as I
    monkeypatch.setattr(I.sb, "asset_by_id", lambda aid: {"id": aid, "meta": {"kind": "block_sheet"}})
    assert I.block_sheet_stale("drawn", ["p1", "p2"]) is False
    monkeypatch.setattr(I.sb, "asset_by_id",
                        lambda aid: {"id": aid, "meta": {"composed_from": ["p1", "old"]}})
    assert I.block_sheet_stale("composed", ["p1", "p2"]) is True
    assert I.block_sheet_stale("composed", ["p1", "old"]) is False
    monkeypatch.setattr(I.sb, "asset_by_id", lambda aid: None)
    assert I.block_sheet_stale("gone", ["p1"]) is True


def test_the_render_restages_after_composing_a_page():
    """A page composed and then not staged is a second of work for nothing:
    the plan on the row was written without it."""
    import ast
    import pathlib
    import handlers.blocks as B
    src = pathlib.Path(B.__file__).read_text()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    assert "_ensure_block_sheet(" in body
    assert 'if payload.get("recompute_refs") or _page_made' in body
    assert body.index("_ensure_block_sheet(") < body.index('payload.get("recompute_refs") or')
