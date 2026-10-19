"""H3 reference modules (COSTU-25): the splice sits on the builder's
conditioning and hands it on to every reader, after motion context, with the
loader's eight slots filled or "(none)" — an unfilled slot must be the pack's
own sentinel or ComfyUI rejects the prompt on a value nobody chose."""
import os

import pytest

import resolve as R

MM_PATH = os.path.join(os.path.dirname(__file__), "..", "..", "infra", "model_map.full.json")


@pytest.fixture(autouse=True)
def _aws(monkeypatch):
    monkeypatch.setattr(R, "TIER", "full")
    monkeypatch.setattr(R, "MODEL_MAP_PATH", MM_PATH)
    monkeypatch.setattr(R, "ensure_model", lambda *a, **k: None)


def _g(**kw):
    return R.resolve("minimax-h3-pdd", "r2v", positive="x", negative="", seed=1,
                     width=1280, height=704, length=56, exact_frames=56,
                     ref_images=["a.png"], mm=R.load_map(), **kw)["graph"]


def _ids(g, cls):
    return [k for k, v in g.items() if v["class_type"] == cls]


def test_off_unless_asked():
    g = _g()
    assert not _ids(g, "MiniMaxH3RefModApply")


def test_apply_sits_between_builder_and_guider():
    g = _g(refmods=[{"file": "qamba/rei.safetensors", "strength": 0.8}])
    [ap] = _ids(g, "MiniMaxH3RefModApply")
    [ld] = _ids(g, "MiniMaxH3RefModsLoader")
    [b] = _ids(g, "MiniMaxH3ReferenceToVideo")
    assert g[ap]["inputs"]["conditioning"][0] == b
    assert g[ap]["inputs"]["mods"] == [ld, 0]
    [gd] = _ids(g, "BasicGuider")
    assert g[gd]["inputs"]["conditioning"] == [ap, 0]
    ins = g[ld]["inputs"]
    assert ins["mod_1"] == "qamba/rei.safetensors" and ins["strength_1"] == 0.8
    assert ins["mod_2"] == R.REFMOD_NONE and ins["mod_8"] == R.REFMOD_NONE


def test_too_many_modules_is_refused():
    with pytest.raises(R.ResolveError):
        _g(refmods=[{"file": f"m{i}.safetensors"} for i in range(9)])
