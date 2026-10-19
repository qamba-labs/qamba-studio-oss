"""PDD's demonstrated envelope (research/maestro2/h3-core.md §2.4): a pass past
10.13 s is logged and stamped on the take's asset meta, never refused."""
import ast

import pytest

import resolve as R
from handlers import blocks as B


@pytest.fixture
def pdd_map(monkeypatch):
    mm = {R.TIER: {"models": {"minimax-h3-pdd": {"pdd": {"nfe": 8}},
                              "minimax-h3": {}}}}
    monkeypatch.setattr(R, "load_map", lambda *a, **k: mm)


def test_only_a_long_pdd_pass_is_past_the_envelope(pdd_map):
    assert B._pdd_envelope_exceeded("minimax-h3-pdd", 260) is True      # 10.83 s
    assert B._pdd_envelope_exceeded("minimax-h3-pdd", 243) is False     # 10.13 s exactly
    assert B._pdd_envelope_exceeded("minimax-h3", 345) is False         # not a PDD row
    assert B._pdd_envelope_exceeded(None, 345) is False


def test_a_lookup_failure_adds_nothing(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("no map")
    monkeypatch.setattr(R, "load_map", boom)
    assert B._pdd_envelope_exceeded("minimax-h3-pdd", 345) is False


def test_the_take_records_its_render_length_and_the_stamp():
    src = open("handlers/blocks.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    assert '"render_ms": h3_timing.frames_to_ms(render_f)' in body
    assert '"pdd_envelope_exceeded": True} if _pdd_long' in body
    # decided before the graph is resolved, so the log line precedes the render
    assert body.index("_pdd_long = _pdd_envelope_exceeded") < body.index("resolved = R.resolve(")
