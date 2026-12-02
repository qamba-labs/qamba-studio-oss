"""The Sol Engine row (`minimax-h3-sol`): NVIDIA's Sol-Attn sparse attention
and a cross-step cache, spliced from core ComfyUI 0.46 nodes.

Pins what a wrong splice gets silently wrong: BOTH the guider and the
scheduler must read the patched model (one alone samples the other off an
unpatched chain), the DynamicCombo option must ride namespaced
(`selection.tau`) or ComfyUI drops it, and the cache must never reach a
distilled row, whose 6-8 trained steps have no near-identical run to skip.
"""
import copy
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest
import resolve as R

MM_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "infra",
                       "model_map.full.json")


@pytest.fixture(autouse=True)
def _map(monkeypatch):
    monkeypatch.setattr(R, "TIER", "full")
    monkeypatch.setattr(R, "MODEL_MAP_PATH", MM_PATH)
    monkeypatch.setattr(R, "ensure_model",
                        lambda model, mm=None: R.load_map()["full"]["models"][model])


def _graph(model, mode):
    return R.resolve(model, mode, positive="p", negative="", seed=1, width=1280,
                     height=704, length=124,
                     ref_images=["a.png"] if mode == "r2v" else None)["graph"]


def _one(g, ct):
    hits = [(k, n) for k, n in g.items() if n.get("class_type") == ct]
    assert len(hits) == 1, f"{ct}: {len(hits)}"
    return hits[0]


@pytest.mark.parametrize("mode", ["t2v", "i2v", "flf", "r2v"])
def test_both_sol_nodes_sit_between_the_loader_and_every_model_consumer(mode):
    g = _graph("minimax-h3-sol", mode)
    bsa_id, bsa = _one(g, "BlockSparseAttention")
    ec_id, ec = _one(g, "EasyCache")
    loader = next(k for k, n in g.items() if n["class_type"] == "UNETLoader")
    chain = {bsa["inputs"]["model"][0], ec["inputs"]["model"][0]}
    assert loader in chain
    for ct in ("BasicGuider", "BasicScheduler"):
        for n in g.values():
            if n["class_type"] == ct:
                assert n["inputs"]["model"][0] in (bsa_id, ec_id)
                assert n["inputs"]["model"][0] != loader


def test_sol_attn_is_selected_with_its_option_namespaced():
    _id, bsa = _one(_graph("minimax-h3-sol", "t2v"), "BlockSparseAttention")
    ins = bsa["inputs"]
    assert ins["selection"] == "sol-attn"
    assert ins["selection.tau"] == pytest.approx(1.3)
    assert "tau" not in ins
    # keeps the generated audio's query rows dense
    assert ins["sink_conditioning"] == "exact_kv_and_rows"


def test_the_plain_row_is_untouched():
    g = _graph("minimax-h3", "t2v")
    assert not any(n["class_type"] in ("BlockSparseAttention", "EasyCache")
                   for n in g.values())


def test_the_cache_is_refused_on_a_distilled_row(monkeypatch):
    mm = copy.deepcopy(R.load_map())
    pdd = mm["full"]["models"]["minimax-h3-pdd"]
    pdd["sol"] = {"cache": {"reuse_threshold": 0.2}}
    monkeypatch.setattr(R, "load_map", lambda *a, **k: mm)
    monkeypatch.setattr(R, "ensure_model",
                        lambda model, m=None: mm["full"]["models"][model])
    with pytest.raises(R.ResolveError, match="distilled"):
        _graph("minimax-h3-pdd", "t2v")


def test_sol_attention_alone_is_allowed_on_a_distilled_row(monkeypatch):
    mm = copy.deepcopy(R.load_map())
    pdd = mm["full"]["models"]["minimax-h3-pdd"]
    pdd["sol"] = {"attn": {"tau": 1.3}}
    monkeypatch.setattr(R, "load_map", lambda *a, **k: mm)
    monkeypatch.setattr(R, "ensure_model",
                        lambda model, m=None: mm["full"]["models"][model])
    g = _graph("minimax-h3-pdd", "r2v")
    _one(g, "BlockSparseAttention")
    assert not any(n["class_type"] == "EasyCache" for n in g.values())
