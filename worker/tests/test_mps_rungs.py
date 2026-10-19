"""The render path on Apple silicon: `resolve.apply_rungs` with `mps`.

WHY. An fp8 or int8 checkpoint does not run on an Apple silicon GPU in this
engine — fp8 needs a cast MPS refuses, int8_convrot a matmul it does not
implement (`src/lib/engineCatalog.ts`, beside `MPS_CANNOT_RUN`, has the
measurement). The recommender stopped PICKING those rungs; this is the rung a
Mac already has on disk, which the old rule ("the declared rung always wins")
would load and die on at the first sampling step, naming neither the model nor
the reason.

`planner.rs` decides the same thing for the pickers (`desktop_render_models`);
its tests pin the same cases, because a disagreement is a row called ready
whose render then refuses.
"""
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import resolve as R  # noqa: E402

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

PRECISION = {
    "declared-fp8.safetensors": "fp8",
    "rung-bf16.safetensors": "fp16",
    "rung-Q4.gguf": "gguf",
    "only-int8.safetensors": "int8",
}

TIER = {
    "image_models": {
        "klein": {
            "unet": "declared-fp8.safetensors",
            "text_encoder": "shared-te-fp8.safetensors",
            "_rungs": [
                {"id": "bf16", "swap": {"declared-fp8.safetensors": "rung-bf16.safetensors"}},
                {"id": "q4", "swap": {"declared-fp8.safetensors": "rung-Q4.gguf"}},
            ],
        },
        "h3-still": {"from_model": "h3", "image_vae": "vae.safetensors"},
    },
    "models": {"h3": {"modes": {"t2v": {"checkpoint": "only-int8.safetensors"}}}},
}


def _machine(tmp_path, files):
    for fn in files:
        d = tmp_path / "models" / "diffusion_models"
        d.mkdir(parents=True, exist_ok=True)
        (d / fn).write_text("")
    R.COMFY_ROOT = str(tmp_path)
    return json.loads(json.dumps(TIER))


def test_a_declared_fp8_on_disk_is_passed_over_for_a_runnable_rung(tmp_path):
    tier = _machine(tmp_path, ["declared-fp8.safetensors", "rung-Q4.gguf"])
    R.apply_rungs(tier, mps=True, precision=PRECISION)
    assert tier["image_models"]["klein"]["unet"] == "rung-Q4.gguf"
    assert "_unrunnable" not in tier["image_models"]["klein"]


def test_the_same_disk_on_a_discrete_card_keeps_the_declared_rung(tmp_path):
    tier = _machine(tmp_path, ["declared-fp8.safetensors", "rung-Q4.gguf"])
    R.apply_rungs(tier, mps=False, precision=PRECISION)
    assert tier["image_models"]["klein"]["unet"] == "declared-fp8.safetensors"


def test_nothing_on_disk_points_the_entry_at_the_best_runnable_rung(tmp_path):
    # So `ensure_model` reports a download that would render, not the fp8.
    tier = _machine(tmp_path, [])
    R.apply_rungs(tier, mps=True, precision=PRECISION)
    assert tier["image_models"]["klein"]["unet"] == "rung-bf16.safetensors"


def test_a_text_encoder_is_never_the_reason(tmp_path):
    # The fp8 encoder is not in the table: ComfyUI runs it on the CPU.
    tier = _machine(tmp_path, ["rung-Q4.gguf"])
    R.apply_rungs(tier, mps=True, precision=PRECISION)
    assert "_unrunnable" not in tier["image_models"]["klein"]


def test_an_entry_with_no_runnable_rung_is_tagged_and_so_is_its_heir(tmp_path):
    tier = _machine(tmp_path, ["only-int8.safetensors"])
    R.apply_rungs(tier, mps=True, precision=PRECISION)
    for sec, key in (("models", "h3"), ("image_models", "h3-still")):
        why = tier[sec][key].get("_unrunnable") or ""
        assert "int8" in why and "Apple silicon" in why, (key, why)
    with pytest.raises(R.ResolveError, match="cannot render on this machine"):
        R.refuse_unrunnable("model", "h3", tier["models"]["h3"])


def test_nothing_is_tagged_off_apple_silicon(tmp_path):
    tier = _machine(tmp_path, ["only-int8.safetensors"])
    R.apply_rungs(tier, mps=False, precision=PRECISION)
    assert not any("_unrunnable" in e for sec in tier.values() for e in sec.values())


def test_a_map_without_the_precision_table_blocks_nothing(tmp_path):
    # A map written before the table: unknown is not unrunnable.
    tier = _machine(tmp_path, ["declared-fp8.safetensors"])
    R.apply_rungs(tier, mps=True, precision=None)
    assert tier["image_models"]["klein"]["unet"] == "declared-fp8.safetensors"
    assert "_unrunnable" not in tier["models"]["h3"]


def test_host_mps_is_asked_of_the_environment_only(monkeypatch):
    # Never of the platform: a test on a Mac developer's laptop must not
    # change behaviour because of where it runs, and the pod never sets it.
    monkeypatch.delenv("QAMBA_HOST_MPS", raising=False)
    assert R.host_mps() is False
    monkeypatch.setenv("QAMBA_HOST_MPS", "0")
    assert R.host_mps() is False
    monkeypatch.setenv("QAMBA_HOST_MPS", "1")
    assert R.host_mps() is True


def _load_real(monkeypatch, tmp_path, mps):
    monkeypatch.setattr(R, "MODEL_MAP_PATH", os.path.join(REPO, "infra", "model_map.desktop.json"))
    monkeypatch.setattr(R, "TIER", "desktop")
    monkeypatch.setattr(R, "COMFY_ROOT", str(tmp_path))
    monkeypatch.setenv("QAMBA_HOST_MPS", "1" if mps else "0")
    return R.load_map()["desktop"]


def test_the_shipped_map_on_a_mac(monkeypatch, tmp_path):
    t = _load_real(monkeypatch, tmp_path, mps=True)
    assert t["models"]["minimax-h3"].get("_unrunnable")
    assert t["models"]["ltx-25"].get("_unrunnable")
    assert t["image_models"]["h3-image"].get("_unrunnable"), "inherits minimax-h3"
    assert not t["models"]["minimax-h3-q4"].get("_unrunnable")
    # Klein 4B is pointed off its fp8 and is not refused.
    assert not t["image_models"]["flux2-klein-4b"].get("_unrunnable")
    assert "fp8" not in t["image_models"]["flux2-klein-4b"]["unet"]
    with pytest.raises(R.ResolveError, match="Apple silicon"):
        R.ensure_model("minimax-h3", {"desktop": t})


def test_the_shipped_map_off_a_mac(monkeypatch, tmp_path):
    t = _load_real(monkeypatch, tmp_path, mps=False)
    assert not any(isinstance(e, dict) and "_unrunnable" in e
                   for sec in t.values() if isinstance(sec, dict) for e in sec.values())


def test_every_seedvr2_checkpoint_is_int8(monkeypatch):
    # `apply_upscale` refuses on an Apple GPU UNCONDITIONALLY, which is only
    # right while every checkpoint it can load is int8. A 16-bit one arriving
    # would make that refusal a false one — this is what notices.
    import graphs
    assert all("int8" in f for f in graphs.SEEDVR2_MODELS.values())
    from handlers import post
    monkeypatch.setenv("QAMBA_HOST_MPS", "1")
    with pytest.raises(RuntimeError, match="int8"):
        post.apply_upscale({"id": "job"}, "in.mp4", "out.mp4")
