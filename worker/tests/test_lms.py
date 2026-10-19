"""LMS — A Little More Sharpness as a post-chain pass (COSTU-24).

Each pin is a silent failure: a guide sized differently from the empty latent
guides half a clip; an LMS adapter spliced BEFORE the sigma shift or read by
only one of guider/scheduler samples an unpatched model; a strength of 0 that
still loaded the adapter would make the A/B's control arm the treatment arm.
"""
import os

import pytest

import graphs
from handlers import post
from handlers import render
import post_chain

H3 = {
    "modes": {"i2v": {"checkpoint": "minimax_h3_fl2va_int8_convrot.safetensors"},
              "r2v": {"checkpoint": "minimax_h3_ref2va_int8_convrot.safetensors"}},
    "text_encoders": ["qwen3vl_32b_minimax_h3_int8_convrot.safetensors"],
    "vae": "minimax_h3_video_vae.safetensors",
    "audio_vae": "minimax_h3_audio_vae.safetensors",
}


def _g(**kw):
    kw.setdefault("width", 576)
    kw.setdefault("height", 1024)
    kw.setdefault("length", 124)
    return graphs.lms_sharpen_graph(H3, "clip.mp4", **kw)


def _cls(g, name):
    return [k for k, v in g.items() if v["class_type"] == name]


def test_renders_on_ref2va_with_the_authors_recipe():
    g = _g()
    assert g["1"]["inputs"]["unet_name"] == "minimax_h3_ref2va_int8_convrot.safetensors"
    [shift] = _cls(g, "MiniMaxH3SigmaShift")
    assert g[shift]["inputs"]["shift_video"] == 12.0
    assert g[shift]["inputs"]["shift_audio"] == 3.0
    [sch] = _cls(g, "BasicScheduler")
    assert g[sch]["inputs"]["scheduler"] == "simple"
    assert g[sch]["inputs"]["steps"] == 8 and g[sch]["inputs"]["denoise"] == 1.0
    [ks] = _cls(g, "KSamplerSelect")
    assert g[ks]["inputs"]["sampler_name"] == "euler"
    [enc] = _cls(g, "CLIPTextEncode")
    assert g[enc]["inputs"]["text"].startswith("Enhance this video with sharp")


def test_adapters_stack_after_the_shift_and_both_consumers_read_the_top():
    g = _g(strength=0.8)
    loras = _cls(g, "LoraLoaderModelOnly")
    names = {g[k]["inputs"]["lora_name"]: k for k in loras}
    turbo, lms = names[graphs.LMS_TURBO_LORA], names[graphs.LMS_LORA]
    assert g[turbo]["inputs"]["model"][0] in _cls(g, "MiniMaxH3SigmaShift")
    assert g[lms]["inputs"]["model"] == [turbo, 0]
    assert g[lms]["inputs"]["strength_model"] == 0.8
    [sch] = _cls(g, "BasicScheduler")
    [gd] = _cls(g, "BasicGuider")
    assert g[sch]["inputs"]["model"] == [lms, 0]
    assert g[gd]["inputs"]["model"] == [lms, 0]


def test_strength_zero_is_the_control_without_the_adapter():
    g = _g(strength=0)
    names = [g[k]["inputs"]["lora_name"] for k in _cls(g, "LoraLoaderModelOnly")]
    assert names == [graphs.LMS_TURBO_LORA]


def test_the_source_frames_are_the_guide_and_the_source_audio_is_kept():
    g = _g()
    [gc] = _cls(g, "GetVideoComponents")
    [guide] = _cls(g, "MiniMaxH3AddGuide")
    assert g[guide]["inputs"]["image"] == [gc, 0]
    assert g[guide]["inputs"]["frame_idx"] == 0
    [lat] = _cls(g, "EmptyMiniMaxH3LatentAV")
    assert g[guide]["inputs"]["latent"] == [lat, 0]
    [samp] = _cls(g, "SamplerCustomAdvanced")
    assert g[samp]["inputs"]["latent_image"] == [lat, 0]
    [cv] = _cls(g, "CreateVideo")
    assert g[cv]["inputs"]["audio"] == [gc, 1]


def test_length_must_already_be_on_the_17n5_grid():
    with pytest.raises(ValueError):
        _g(length=120)


def test_needs_a_ref2va_checkpoint():
    with pytest.raises(ValueError):
        graphs.lms_sharpen_graph({**H3, "modes": {"i2v": H3["modes"]["i2v"]}},
                                 "c.mp4", width=64, height=64, length=22)


def test_conform_size_is_ai_toolkits():
    # the author's own comparison label: a 422x736 clip at 0.59 MP -> 576x1024
    assert graphs.lms_conform_size(422, 736, 0.59) == (576, 1024)
    w, h = graphs.lms_conform_size(1280, 704, 0.59)
    assert w % 32 == 0 and h % 32 == 0


def test_target_area_native_is_capped_and_floored():
    assert post.lms_target_mp(1280, 704) == pytest.approx(0.90112)
    assert post.lms_target_mp(1920, 1080) == post.LMS_MAX_MP
    assert post.lms_target_mp(320, 240) == post.LMS_MIN_MP
    assert post.lms_target_mp(1280, 704, 0.59) == 0.59
    with pytest.raises(RuntimeError):
        post.lms_target_mp(1280, 704, 5)


def test_frames_pad_up_onto_the_grid_and_never_shorten():
    assert post.lms_frames(8000) == (192, 192)      # already 17*11+5
    assert post.lms_frames(5000) == (120, 124)
    n, L = post.lms_frames(4250)
    assert L >= n and (L - 5) % 17 == 0


def test_chain_order_stage_and_conflict():
    assert post_chain.POST_ORDER[0] == "lms"
    assert post_chain.POST_STAGE["lms"] == "source"
    assert "lms" in post_chain.GPU_OPS
    assert post_chain.chain_conflict({"lms": True, "ltx_refine": True})
    assert post_chain.chain_conflict({"lms": True, "upscale": True}) is None
    assert "lms" in post.APPLIERS


def test_settings_zero_strength_survives_and_defaults_stay_out_of_params(monkeypatch):
    opts = render._post_opts({"post_lms_strength": 0, "post_lms_size": "0.59"})
    assert opts["lms_strength"] == 0.0 and opts["lms_size"] == "0.59"
    assert render._post_opts({"post_lms_strength": 7})["lms_strength"] == 1.5
    assert render._post_opts({"post_lms_size": "4k"})["lms_size"] == "native"
    assert render._post_opts({})["lms_strength"] == 1.0
