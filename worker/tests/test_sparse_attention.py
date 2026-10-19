"""Core block-sparse attention (Sol-Attn) as an opt-in resolve() splice
(COSTU-37 / COSTU-43).

Pinned here because each failure is silent: a node spliced BEFORE the PDD apply
would patch a model the apply then replaces; a DynamicCombo sub-input written
bare (`tau`) instead of namespaced (`selection.tau`) is dropped by ComfyUI and
the node runs its own default; and a splice that fired without being asked for
would change every render's picture.
"""
import os

import pytest

import resolve as R  # noqa: E402

MM_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "infra", "model_map.full.json")


@pytest.fixture(autouse=True)
def _aws_map_no_disk(monkeypatch):
    # resolve reads MODEL_MAP/MODEL_TIER at IMPORT time; under the full suite
    # another test imported it first, so patch the module constants per test
    # (test_pdd.py's pattern) rather than the environment.
    monkeypatch.setattr(R, "TIER", "full")
    monkeypatch.setattr(R, "MODEL_MAP_PATH", MM_PATH)
    monkeypatch.setattr(R, "ensure_model", lambda *a, **k: None)


def _r2v(**kw):
    mm = R.load_map()
    return R.resolve("minimax-h3-pdd", "r2v", positive="x", negative="", seed=1,
                     width=1280, height=704, length=56, exact_frames=56,
                     ref_images=["a.png"], mm=mm, **kw)["graph"]


def _sparse(g):
    return [k for k, v in g.items() if v["class_type"] == "BlockSparseAttention"]


def test_off_unless_asked_for():
    assert _sparse(_r2v()) == []


def test_sits_last_in_the_model_chain_after_the_pdd_apply():
    g = _r2v(sparse_attention=True)
    [sa] = _sparse(g)
    readers = sorted(v["class_type"] for v in g.values()
                     for iv in v.get("inputs", {}).values()
                     if isinstance(iv, list) and iv and iv[0] == sa)
    # BOTH H3 model consumers read the sparse-patched model — patching only
    # the guider would sample the scheduler off an unpatched model.
    assert readers == ["BasicGuider", "BasicScheduler"]
    loader, chain = R._model_chain(g, [sa, 0])
    kinds = [g[c]["class_type"] for c in chain]
    assert kinds[-1] == "BlockSparseAttention"
    assert "MiniMaxH3PDDAccApply" in kinds


def test_dynamic_combo_sub_inputs_are_namespaced():
    g = _r2v(sparse_attention={"tau": 1.6})
    ins = g[_sparse(g)[0]]["inputs"]
    assert ins["selection"] == "sol-attn"
    assert ins["selection.tau"] == 1.6
    assert "tau" not in ins
    # the H3 audio rows stay exact by default — dialogue is lip-synced to them
    assert ins["sink_conditioning"] == "exact_kv_and_rows"


def test_keep_percent_methods_and_unknown_method():
    g = _r2v(sparse_attention={"method": "sla", "keep_percent": 20})
    ins = g[_sparse(g)[0]]["inputs"]
    assert ins["selection"] == "sla" and ins["selection.keep_percent"] == 20.0
    assert "selection.tau" not in ins
    with pytest.raises(R.ResolveError):
        _r2v(sparse_attention={"method": "dense-please"})
