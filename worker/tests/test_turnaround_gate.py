"""A character's identity reference is their TURNAROUND SHEET.

One anime episode (2026-12-16) rendered four of its five people from a
head-and-shoulders face plate. Nothing chose that: their body-sheet jobs had
failed on a provider's empty balance, the turnaround takes that depended on
them died as dependencies, and `ref_plan_for` fell back down its preference
order without a word. A face plate has no costume in it, so each block dressed
those people from prose.

So a launch now looks for anyone staged on something other than a turnaround,
draws the sheet first, and makes the blocks that stage them wait for it and
restage their references.
"""
import ast
import pathlib

import handlers.blocks as B

SRC = pathlib.Path(B.__file__).read_text()


def _char(entry_id, role, name="Aiko"):
    return {"purpose": "character", "entry_id": entry_id, "role": role,
            "name": name, "label": name, "asset_id": f"{entry_id}-{role}"}


# -- finding the gap ----------------------------------------------------------

def test_a_face_plate_is_a_gap_and_a_turnaround_is_not():
    rows = [{"ref_plan": [_char("e1", "face"), _char("e2", "turnaround", "Oru"),
                          {"purpose": "environment", "entry_id": "env", "role": "master"}]},
            {"ref_plan": [_char("e3", "full_body", "Kenta"), _char("e1", "face")]}]
    assert B.turnaround_gaps(rows) == {"e1": "Aiko", "e3": "Kenta"}


def test_no_cast_means_no_gap():
    assert B.turnaround_gaps([{"ref_plan": None}, {}]) == {}


# -- the preference order -----------------------------------------------------

def _pick_order():
    """The identity preference tuple inside `ref_plan_for`, read from source —
    the function reaches the database on its first line."""
    fn = next(n for n in ast.walk(ast.parse(SRC))
              if isinstance(n, ast.FunctionDef) and n.name == "ref_plan_for")
    for node in ast.walk(fn):
        if (isinstance(node, ast.Assign) and len(node.targets) == 1
                and getattr(node.targets[0], "id", "") == "order"):
            return ast.literal_eval(node.value)
    raise AssertionError("ref_plan_for no longer assigns `order`")


def test_the_turnaround_leads_and_the_face_plate_is_the_last_picture_of_a_person():
    order = _pick_order()
    assert order[0] == "turnaround"
    # A whole figure beats a head: the face plate is the last resort that still
    # shows the person at all.
    assert order.index("full_body") < order.index("face")
    assert order.index("outfit") < order.index("face")


# -- drawing the missing sheet ------------------------------------------------

class FakeDb:
    def __init__(self, entries, assets, jobs=()):
        self.entries, self.assets, self.jobs = entries, assets, list(jobs)
        self.inserted, self.patched = [], []

    def get(self, path):
        if path.startswith("bible_entries?id=eq."):
            eid = path.split("id=eq.")[1].split("&")[0]
            return [e for e in self.entries if e["id"] == eid]
        if path.startswith("bible_assets?entry_id=eq."):
            eid = path.split("entry_id=eq.")[1].split("&")[0]
            assert "slot=lt.90" in path, "an archived sheet is not a sheet"
            return [a for a in self.assets if a["entry_id"] == eid and a["slot"] < 90]
        if path.startswith("jobs?kind=eq.orbit_sheet"):
            return self.jobs
        raise AssertionError(f"unstubbed query: {path}")

    def insert(self, table, row):
        row = {**row, "id": f"job{len(self.inserted) + 1}"}
        self.inserted.append((table, row))
        return row

    def patch(self, path, body):
        self.patched.append((path, body))


def _db(monkeypatch, **kw):
    db = FakeDb(**kw)
    for name in ("get", "insert", "patch"):
        monkeypatch.setattr(B.sb, name, getattr(db, name))
    return db


EP = {"id": "ep1", "project_id": "proj1"}
AIKO = {"id": "e1", "name": "Aiko", "kind": "character", "doc": {}}
FACE = {"entry_id": "e1", "role": "face", "slot": 0}


def test_a_missing_turnaround_is_drawn_from_the_plates_the_entry_holds(monkeypatch):
    db = _db(monkeypatch, entries=[AIKO], assets=[FACE])
    out = B.queue_turnaround_sheets({"e1": "Aiko"}, payload={}, ep=EP, prio=50)
    assert out == {"e1": "job1"}
    table, job = db.inserted[0]
    assert table == "jobs" and job["kind"] == "orbit_sheet"
    assert job["payload"]["entry_id"] == "e1"
    assert job["payload"]["sheet_mode"] == "coverage"
    # Ahead of the blocks, which queue at the launch's own priority.
    assert job["priority"] < 50
    assert job["lane"] == "gpu"


def test_a_take_already_in_flight_is_adopted_not_doubled(monkeypatch):
    db = _db(monkeypatch, entries=[AIKO], assets=[FACE],
             jobs=[{"id": "live1", "payload": {"entry_id": "e1"}}])
    assert B.queue_turnaround_sheets({"e1": "Aiko"}, payload={}, ep=EP) == {"e1": "live1"}
    assert db.inserted == []


def test_an_entry_that_already_has_one_queues_nothing(monkeypatch):
    """The plan on a block can be older than the sheet (a resume)."""
    db = _db(monkeypatch, entries=[AIKO],
             assets=[FACE, {"entry_id": "e1", "role": "turnaround", "slot": 0}])
    assert B.queue_turnaround_sheets({"e1": "Aiko"}, payload={}, ep=EP) == {}
    assert db.inserted == []


def test_an_archived_turnaround_does_not_count(monkeypatch):
    db = _db(monkeypatch, entries=[AIKO],
             assets=[FACE, {"entry_id": "e1", "role": "turnaround", "slot": 90}])
    assert B.queue_turnaround_sheets({"e1": "Aiko"}, payload={}, ep=EP) == {"e1": "job1"}
    assert len(db.inserted) == 1


def test_a_variant_with_no_plate_gets_its_parents_sheet_once(monkeypatch):
    variant = {"id": "v1", "name": "Aiko — Festival robe", "kind": "character",
               "doc": {"variant_of": "e1"}}
    db = _db(monkeypatch, entries=[AIKO, variant], assets=[FACE])
    out = B.queue_turnaround_sheets({"e1": "Aiko", "v1": "Aiko"}, payload={}, ep=EP)
    # Both wait for the SAME take: it is one person's sheet.
    assert out == {"e1": "job1", "v1": "job1"}
    assert [j["payload"]["entry_id"] for _t, j in db.inserted] == ["e1"]


def test_nothing_to_build_from_is_reported_and_does_not_block_the_render(monkeypatch):
    db = _db(monkeypatch, entries=[AIKO], assets=[])
    assert B.queue_turnaround_sheets({"e1": "Aiko"}, payload={}, ep=EP) == {}
    assert db.inserted == []


def test_the_backfill_can_be_switched_off(monkeypatch):
    db = _db(monkeypatch, entries=[AIKO], assets=[FACE])
    for payload in ({"turnaround_backfill": False},
                    {"params": {"turnaround_backfill": False}}):
        assert B.queue_turnaround_sheets({"e1": "Aiko"}, payload=payload, ep=EP) == {}
    assert db.inserted == []


def test_a_desktop_launch_with_no_sheet_lane_queues_nothing(monkeypatch):
    """A job on a lane nothing claims waits forever and holds its blocks."""
    db = _db(monkeypatch, entries=[AIKO], assets=[FACE])
    lanes = {"master_pass": "local", "sheet_compose": "local"}
    assert B.queue_turnaround_sheets({"e1": "Aiko"}, payload={"lanes": lanes}, ep=EP) == {}
    assert db.inserted == []
    out = B.queue_turnaround_sheets(
        {"e1": "Aiko"}, payload={"lanes": {**lanes, "orbit_sheet": "local"}}, ep=EP)
    assert out == {"e1": "job1"}
    assert db.inserted[0][1]["lane"] == "local"


def test_a_refused_sheet_does_not_take_the_launch_with_it(monkeypatch):
    """The wallet refuses a paid child that takes a member's reservation past
    what they approved. The launch goes on; nobody waits for a job that was
    never queued."""
    variant = {"id": "v1", "name": "Aiko — Festival robe", "kind": "character",
               "doc": {"variant_of": "e1"}}
    db = _db(monkeypatch, entries=[AIKO, variant], assets=[FACE])

    def refuse(table, row):
        raise RuntimeError("approval_required")
    monkeypatch.setattr(B.sb, "insert", refuse)
    assert B.queue_turnaround_sheets({"e1": "Aiko", "v1": "Aiko"}, payload={}, ep=EP) == {}
    assert db.inserted == []


# -- the blocks wait, and restage ---------------------------------------------

def _queue(monkeypatch, row, sheet_jobs, want_sheets=False):
    db = _db(monkeypatch, entries=[], assets=[])
    mp, n = B._queue_block_jobs(
        row, [], payload={}, ep=EP, want_sheets=want_sheets, mp_lane="gpu",
        slice_lane="cpu", model_id="h3-local", sheet_jobs=sheet_jobs)
    master = next(j for _t, j in db.inserted if j["kind"] == "master_pass")
    return master, db


def test_a_block_staging_a_gap_waits_for_the_sheet_and_restages(monkeypatch):
    row = {"id": "b1", "idx": 0, "beat_ids": ["x"], "audio_mode": "native",
           "ref_plan": [_char("e1", "face")]}
    master, _db_ = _queue(monkeypatch, row, {"e1": "sheet1"})
    assert "sheet1" in master["depends_on"]
    # The plan on the row names the face plate; the render must read the
    # entry again once the sheet exists.
    assert master["payload"]["recompute_refs"] is True


def test_a_block_that_stages_nobody_in_the_gap_is_untouched(monkeypatch):
    row = {"id": "b2", "idx": 1, "beat_ids": ["x"], "audio_mode": "native",
           "ref_plan": [_char("e2", "turnaround", "Oru")]}
    master, _db_ = _queue(monkeypatch, row, {"e1": "sheet1"})
    assert master["depends_on"] == []
    assert "recompute_refs" not in master["payload"]


def test_one_sheet_two_people_is_one_dependency(monkeypatch):
    row = {"id": "b3", "idx": 2, "beat_ids": ["x"], "audio_mode": "native",
           "ref_plan": [_char("e1", "face"), _char("v1", "face")]}
    master, _db_ = _queue(monkeypatch, row, {"e1": "sheet1", "v1": "sheet1"})
    assert master["depends_on"] == ["sheet1"]


def test_both_launch_paths_hand_the_sheet_jobs_to_the_block_queue():
    """A resume that skipped the gate would render the blocks it queues from
    the fallback picture while a fresh launch waited for the sheet."""
    tree = ast.parse(SRC)
    for name in ("handle_launch_render", "_resume_launch"):
        fn = next(n for n in ast.walk(tree)
                  if isinstance(n, ast.FunctionDef) and n.name == name)
        calls = [n for n in ast.walk(fn) if isinstance(n, ast.Call)
                 and getattr(n.func, "id", "") == "_queue_block_jobs"]
        assert calls, name
        for c in calls:
            assert any(k.arg == "sheet_jobs" for k in c.keywords), name
        assert any(isinstance(n, ast.Call)
                   and getattr(n.func, "id", "") == "queue_turnaround_sheets"
                   for n in ast.walk(fn)), name


def test_a_render_from_a_fallback_picture_says_so():
    """The silent half: a block that still stages a face plate at render time
    names the person in the journal."""
    fn = next(n for n in ast.walk(ast.parse(SRC))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(SRC, fn)
    assert "turnaround_gaps([block])" in body
    assert "WITHOUT a turnaround sheet" in body
