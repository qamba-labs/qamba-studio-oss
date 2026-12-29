"""An episode pass: re-rendering an episode that already has a take on every
block (v2 of a delivered cut) as normal master passes. Counted by take, every
sibling is delivered from the pass's first block, so the review-batch cadence
and `assemble_cut` fired after every block; a pass counts its own jobs."""
import ast

from handlers import blocks as B


def _jobs(monkeypatch, rows):
    seen = []
    def get(path, *a, **k):
        seen.append(path)
        return rows
    monkeypatch.setattr(B.sb, "get", get)
    return seen


def test_the_last_job_of_the_pass_is_last(monkeypatch):
    seen = _jobs(monkeypatch, [{"id": "j1", "status": "done"}, {"id": "j2", "status": "done"},
                               {"id": "j3", "status": "running"}])
    assert B._episode_pass_progress("v2", "j3") == (3, True)
    assert "payload->>episode_pass=eq.v2" in seen[0] and "kind=in.(master_pass,api_generate)" in seen[0]


def test_a_queued_or_running_pass_job_means_not_last(monkeypatch):
    _jobs(monkeypatch, [{"id": "j1", "status": "running"}, {"id": "j2", "status": "queued"}])
    assert B._episode_pass_progress("v2", "j1") == (1, False)


def test_a_failed_pass_job_does_not_hold_the_assembly(monkeypatch):
    _jobs(monkeypatch, [{"id": "j1", "status": "error"}, {"id": "j2", "status": "running"}])
    assert B._episode_pass_progress("v2", "j2") == (1, True)


def test_a_lookup_failure_is_not_last(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("db down")
    monkeypatch.setattr(B.sb, "get", boom)
    assert B._episode_pass_progress("v2", "j1") == (0, False)


def test_a_delivered_take_counts_a_pass_by_its_own_jobs():
    src = open("handlers/blocks.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "after_take")
    body = ast.get_source_segment(src, fn)
    i = body.index('pass_id = payload.get("episode_pass")')
    assert body.index("done_now, is_last = _episode_pass_progress(pass_id, jid)", i) > i
    assert body.index("_delivered(s, block[\"id\"])", i) > i
