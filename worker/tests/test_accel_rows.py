"""The two ref2va distills from the H3 Acceleration Arena, as A/B rows.

huggingface.co/spaces/multimodalart/h3-acceleration-arena ranks 26 H3
acceleration variants by blind human votes on t2v/i2v clips. Only five load
onto the ref2va checkpoint every episode block renders on; two are new to us:
lightx2v's Ref2VA Turbo 8-step v1.0 768p and Plaguekind's Parasyte Turbo.

What a wrong splice gets SILENTLY wrong, pinned here:
- the loader must be core's BYPASS loader: a merge into our int8_convrot base
  rounds part of the delta away and the render just comes back softer;
- the flow shift must be the one the distill was trained at, set by
  MiniMaxH3SigmaShift (video AND audio; its display name is ModelSamplingMiniMaxH3) before BOTH the guider and the
  scheduler read the model — a shift only one of them sees samples one stream
  off its grid;
- the sampler is euler on the `simple` grid at the distill's step count.
"""
import os

import pytest

import resolve as R

MM_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "infra", "model_map.full.json")


@pytest.fixture(autouse=True)
def _map(monkeypatch):
    monkeypatch.setattr(R, "TIER", "full")
    monkeypatch.setattr(R, "MODEL_MAP_PATH", MM_PATH)
    monkeypatch.setattr(R, "ensure_model",
                        lambda model, mm=None: R.load_map()["full"]["models"][model])


def _graph(model):
    return R.resolve(model, "r2v", positive="p", negative="", seed=1, width=1280,
                     height=704, length=124, ref_images=["a.png"])["graph"]


def _one(g, ct):
    hits = [(nid, n) for nid, n in g.items() if n.get("class_type") == ct]
    assert len(hits) == 1, (ct, hits)
    return hits[0]


@pytest.mark.parametrize("model,lora,strength,steps,shift", [
    ("minimax-h3-lx2v-ref8", "minimax_h3_lightx2v_ref2v_turbo_8step_v10_768p.safetensors", 1.0, 8, 6.0),
    ("minimax-h3-parasyte", "H3-PK-Parasyte-Turbo.safetensors", 4.5, 6, 8.0),
])
def test_the_distill_is_bypassed_shifted_and_sampled_on_its_own_grid(model, lora, strength, steps, shift):
    g = _graph(model)
    lid, lnode = _one(g, "LoraLoaderBypassModelOnly")
    assert lnode["inputs"]["lora_name"] == lora
    assert lnode["inputs"]["strength_model"] == strength
    assert not [n for n in g.values() if n.get("class_type") in
                ("LoraLoaderModelOnly", "MiniMaxH3TurboLoRA", "MiniMaxH3PDDAccApply")]
    sid, snode = _one(g, "MiniMaxH3SigmaShift")
    assert snode["inputs"]["shift_video"] == shift and snode["inputs"]["shift_audio"] == 3.0
    # one MODEL chain: loader -> shift -> lora (latest splice nearest the loader),
    # and BOTH consumers read its far end
    loader = _one(g, "UNETLoader")[0]
    assert snode["inputs"]["model"] == [loader, 0]
    assert lnode["inputs"]["model"] == [sid, 0]
    assert _one(g, "BasicGuider")[1]["inputs"]["model"] == [lid, 0]
    sched = _one(g, "BasicScheduler")[1]
    assert sched["inputs"]["model"] == [lid, 0]
    assert sched["inputs"]["steps"] == steps and sched["inputs"]["scheduler"] == "simple"
    assert _one(g, "KSamplerSelect")[1]["inputs"]["sampler_name"] == "euler"


def test_the_rows_are_r2v_only_and_marked_experimental():
    mods = R.load_map()["full"]["models"]
    for k in ("minimax-h3-lx2v-ref8", "minimax-h3-parasyte"):
        assert list(mods[k]["modes"]) == ["r2v"]
        assert "ref2va" in mods[k]["modes"]["r2v"]["checkpoint"]
        assert mods[k]["experimental"]


def test_a_shift_beside_pdd_is_refused(monkeypatch):
    real = R.load_map
    def patched():
        m = real()
        m["full"]["models"]["minimax-h3-pdd"] = {**m["full"]["models"]["minimax-h3-pdd"],
                                               "shift": {"video": 8.0, "audio": 3.0}}
        return m
    monkeypatch.setattr(R, "load_map", patched)
    with pytest.raises(R.ResolveError, match="shift"):
        R.resolve("minimax-h3-pdd", "r2v", positive="p", negative="", seed=1, width=1280,
                  height=704, length=124, ref_images=["a.png"])
