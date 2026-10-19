"""Opt-in modules a build may leave out: a flag that asks for one must fall back, not fail.

`chain_anchor.py` and `chain_motion.py` are listed in `.oss-strip`: they carry numbers and a scoring
rule taken from a reference studio whose licence does not cover the AGPL open build
(`NOTES-maestro-provenance.md`). The shared handlers import each only when its flag is set, and a
build without the file has to open the chain on the last frame / render the ordinary chain between
the stills, with a log line, rather than raise ModuleNotFoundError at render time.

This file is NOT stripped: in the open build the modules really are absent, so the same tests
exercise the real fallback there.
"""
import ast
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from handlers import blocks  # noqa: E402

TAKE = {"id": "take-asset", "b2_key": "blocks/EP1/003/take_j.mp4", "project_id": "p",
        "meta": {"block_id": "b3", "last_frame_asset_id": "last-frame"}}


@pytest.fixture
def chained(monkeypatch):
    monkeypatch.setattr(blocks, "_load_block",
                        lambda bid: {"id": bid, "idx": 3, "active_take_id": "tk"})
    monkeypatch.setattr(blocks.sb, "get", lambda q: [{"id": "tk", "asset_id": "take-asset"}])
    monkeypatch.setattr(blocks.sb, "asset_by_id",
                        lambda aid: TAKE if aid == "take-asset" else {"id": aid})
    return {"chain_from_block_id": "b3"}


def test_a_flagged_sharp_anchor_without_its_module_opens_on_the_last_frame(chained, monkeypatch):
    lines = []
    monkeypatch.setattr(blocks, "log", lambda msg: lines.append(msg))
    monkeypatch.setitem(sys.modules, "chain_anchor", None)   # import -> ImportError
    got = blocks._chain_frame_asset(chained, {}, {"chain_anchor": "sharp"})
    assert got["id"] == "last-frame"
    assert any("not in this build" in m for m in lines)


@pytest.mark.parametrize("module", ["chain_anchor", "chain_motion"])
def test_every_import_of_a_strippable_module_is_guarded(module):
    src = open(blocks.__file__).read()
    tree = ast.parse(src)
    sites = [n for n in ast.walk(tree) if isinstance(n, ast.Import)
             and any(a.name == module for a in n.names)]
    assert sites, f"blocks.py no longer imports {module} — update this test and .oss-strip together"
    guarded = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Try):
            caught = {getattr(h.type, "id", None) for h in node.handlers}
            if caught & {"ImportError", "ModuleNotFoundError"}:
                for s in node.body:
                    for n in ast.walk(s):
                        if isinstance(n, ast.Import) and any(a.name == module for a in n.names):
                            guarded.add(id(n))
    assert all(id(n) in guarded for n in sites), \
        f"an `import {module}` in blocks.py is not inside try/except ImportError"


def test_the_strip_list_names_both_modules_and_their_tests():
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    path = os.path.join(root, ".oss-strip")
    if not os.path.exists(path):          # the open build strips the list itself
        pytest.skip(".oss-strip is not carried in this tree")
    entries = {ln.strip() for ln in open(path) if ln.strip() and not ln.startswith("#")}
    for p in ("worker/chain_anchor.py", "worker/chain_motion.py",
              "worker/tests/test_chain_anchor.py", "worker/tests/test_chain_motion.py"):
        assert p in entries, p
