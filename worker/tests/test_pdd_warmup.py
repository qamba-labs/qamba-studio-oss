"""The PDD warmup split (h3-core.md §2.10): the undistilled model samples the
first steps of PDD's own schedule, and the PDD-patched model finishes the same
latent with no fresh noise. What a wrong splice gets silently wrong: stage 1 on
the PATCHED model (the split does nothing), stage 2 re-noising (a second
render, not a continuation), or a split off PDD's grid (the node refuses it)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest
import resolve as R

MM_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "infra", "model_map.full.json")


@pytest.fixture(autouse=True)
def _map(monkeypatch):
    monkeypatch.setattr(R, "TIER", "full")
    monkeypatch.setattr(R, "MODEL_MAP_PATH", MM_PATH)
    monkeypatch.setattr(R, "ensure_model",
                        lambda model, mm=None: R.load_map()["full"]["models"][model])


def _graph(model="minimax-h3-pdd", **kw):
    return R.resolve(model, "r2v", positive="p", negative="", seed=1, width=1216,
                     height=672, length=124, ref_images=["a.png"],
                     loras=[{"key": "camera", "strength": 0.4}], **kw)["graph"]


def _id(g, ct):
    ids = [nid for nid, n in g.items() if n.get("class_type") == ct]
    return ids


def test_the_spec():
    assert R.pdd_warmup_spec(None) is None and R.pdd_warmup_spec(False) is None
    assert R.pdd_warmup_spec(True) == {"base_steps": 2}
    assert R.pdd_warmup_spec(3) == {"base_steps": 3}
    assert R.pdd_warmup_spec({"base_steps": 99}) == {"base_steps": 6}


def test_stage_one_is_the_base_model_on_the_head_of_pdds_own_schedule():
    g = _graph(pdd_warmup=True)
    pdd = _id(g, "MiniMaxH3PDDAccApply")[0]
    split = _id(g, "SplitSigmas")[0]
    assert g[split]["inputs"] == {"sigmas": [pdd, 1], "step": 2}
    samplers = _id(g, "SamplerCustomAdvanced")
    assert len(samplers) == 2
    s1 = next(s for s in samplers if g[s]["inputs"]["sigmas"] == [split, 0])
    s2 = next(s for s in samplers if g[s]["inputs"]["sigmas"] == [split, 1])
    # stage 2 continues stage 1, no fresh noise
    assert g[s2]["inputs"]["latent_image"] == [s1, 0]
    assert g[g[s2]["inputs"]["noise"][0]]["class_type"] == "DisableNoise"
    assert g[g[s1]["inputs"]["noise"][0]]["class_type"] != "DisableNoise"
    # the base guider's chain carries the LoRA and NOT the PDD apply
    base_guider = g[s1]["inputs"]["guider"][0]
    _, chain = R._model_chain(g, g[base_guider]["inputs"]["model"])
    classes = [g[a]["class_type"] for a in chain]
    assert "MiniMaxH3PDDAccApply" not in classes
    assert "LoraLoaderModelOnly" in classes
    # the PDD guider still reads the PDD chain, and both read one conditioning
    pdd_guider = g[s2]["inputs"]["guider"][0]
    _, pchain = R._model_chain(g, g[pdd_guider]["inputs"]["model"])
    assert pdd in pchain
    assert g[base_guider]["inputs"]["conditioning"] == g[pdd_guider]["inputs"]["conditioning"]
    # one euler sampler for both
    assert g[s1]["inputs"]["sampler"] == g[s2]["inputs"]["sampler"]


def test_everything_downstream_still_reads_stage_two():
    g = _graph(pdd_warmup=True)
    split = _id(g, "SplitSigmas")[0]
    s2 = next(s for s in _id(g, "SamplerCustomAdvanced")
              if g[s]["inputs"]["sigmas"] == [split, 1])
    readers = {nid for nid, n in g.items() for v in n.get("inputs", {}).values()
               if isinstance(v, list) and len(v) == 2 and v[0] == s2}
    assert readers and all(g[r]["class_type"] != "SamplerCustomAdvanced" for r in readers)


def test_off_by_default_and_ignored_on_a_non_pdd_row():
    assert not _id(_graph(), "SplitSigmas")
    g = _graph(model="minimax-h3", pdd_warmup=True)
    assert not _id(g, "SplitSigmas") and len(_id(g, "SamplerCustomAdvanced")) == 1
