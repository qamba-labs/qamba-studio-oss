"""MiniMax-H3-Image (2026-11-10): the native H3 still model on core ComfyUI.

The reference images ride an AUTOGROW input whose keys are namespaced
(`images.image_0`, 0-based); `_fit_node_inputs` must keep them, or the render
silently drops every reference and composes from text alone.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest
import graphs

SPEC = {"unet": "minimax_h3_image_pruned_int8_convrot.safetensors",
        "clip": "qwen3vl_32b_minimax_h3_int8_convrot.safetensors",
        "clip_type": "minimax", "vae": "minimax_h3_image_vae_fp16.safetensors",
        "steps": 6, "cfg": 1.0, "sampler": "euler", "scheduler": "simple"}

# The node's own declaration, as /object_info serves it (trimmed).
NODE_SPEC = {"input": {"required": {"clip": ["CLIP"], "prompt": ["STRING", {}],
                                    "width": ["INT", {"default": 0}],
                                    "height": ["INT", {"default": 0}]},
                       "optional": {"vae": ["VAE"], "images": ["COMFY_AUTOGROW_V3", {}]}}}


def _cond(g):
    return next(n for n in g.values()
                if n["class_type"] == "MiniMaxH3ImageConditioning")


def test_dims_scale_up_to_the_native_area_and_keep_the_aspect():
    w, h = graphs.h3_native_image_dims(1280, 704)
    assert w * h >= 2048 * 2048 * 0.95
    assert abs(w / h - 1280 / 704) < 0.02
    assert w % 32 == 0 and h % 32 == 0


def test_dims_never_exceed_the_ceiling():
    w, h = graphs.h3_native_image_dims(8000, 8000)
    assert w * h <= graphs.H3_NATIVE_IMAGE_MAX_AREA


def test_references_survive_the_node_fit_as_namespaced_autogrow_keys():
    g = graphs.h3_native_image_graph(SPEC, "p", 1, 1280, 704,
                                     refs=["a.png", "b.png", "c.png"],
                                     node_spec=NODE_SPEC)
    ins = _cond(g)["inputs"]
    keys = sorted(k for k in ins if k.startswith("images."))
    assert keys == ["images.image_0", "images.image_1", "images.image_2"]
    loads = {k: n["inputs"]["image"] for k, n in g.items()
             if n["class_type"] == "LoadImage"}
    assert sorted(loads.values()) == ["a.png", "b.png", "c.png"]


def test_an_edit_follows_the_source_size():
    g = graphs.h3_native_image_graph(SPEC, "p", 1, 1280, 704, refs=["src.png"],
                                     follow_source=True, node_spec=NODE_SPEC)
    ins = _cond(g)["inputs"]
    assert ins["width"] == 0 and ins["height"] == 0


def test_cfg_one_feeds_a_zeroed_negative_and_six_steps():
    g = graphs.h3_native_image_graph(SPEC, "p", 1, 1024, 1024, node_spec=NODE_SPEC)
    ks = next(n for n in g.values() if n["class_type"] == "KSampler")
    assert ks["inputs"]["steps"] == 6 and ks["inputs"]["cfg"] == 1.0
    assert any(n["class_type"] == "ConditioningZeroOut" for n in g.values())


def test_fit_keeps_namespaced_keys_and_drops_unknown_ones():
    out = graphs._fit_node_inputs({"images.image_0": ["1", 0], "bogus": 1,
                                   "prompt": "x"}, NODE_SPEC)
    assert "images.image_0" in out and "prompt" in out and "bogus" not in out
