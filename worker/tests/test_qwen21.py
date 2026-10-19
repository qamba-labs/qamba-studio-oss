"""Qwen Image 2.1 (COSTU-44): the graph is the API form of Comfy-Org's own
templates, and every way it can go wrong renders a picture anyway — which is
why each shape is pinned here.

* A reference that reaches the encode under a BARE key (`image1`) is dropped by
  ComfyUI, not rejected: the render succeeds and ignores the sheet.
* An edit whose sampler starts from an EmptyLatentImage is a new picture that
  merely resembles the source.
* A compose whose sampler starts from the encode's latent is an edit of
  reference 1 (usually a FACE sheet) at the face sheet's size.
"""
import graphs
import image_prompt

Q = {"family": "qwen21", "unet": "u.safetensors", "text_encoder": "te.safetensors",
     "vae": "v.safetensors", "steps": 40, "cfg": 1.0, "max_refs": 10, "ref_resolution": 1024}

# Shaped like /object_info for the core node: the autogrow GROUP is declared,
# never its numbered slots.
ENC_SPEC = {"input": {
    "required": {"clip": ["CLIP"], "prompt": ["STRING", {}], "negative_prompt": ["STRING", {}],
                 "resolution": ["INT", {"default": 1024}]},
    "optional": {"vae": ["VAE"],
                 "images": ["COMFY_AUTOGROW_V3", {"template": {"prefix": "image_"}}]}}}


def _cls(g, name):
    return [k for k, n in g.items() if n["class_type"] == name]


def test_t2i_is_an_empty_latent_with_no_cache_and_no_images():
    g = graphs.qwen21_graph(Q, "a canal at night", 7, 1280, 720, node_spec=ENC_SPEC)
    assert not _cls(g, "QwenImage21Cache") and not _cls(g, "LoadImage")
    ks = g[_cls(g, "KSampler")[0]]["inputs"]
    assert ks["latent_image"] == ["6", 0] and ks["cfg"] == 1.0 and ks["steps"] == 40
    assert ks["positive"] == ["7", 0] and ks["negative"] == ["7", 1]
    assert g["6"]["inputs"]["width"] == 1280 and g["6"]["inputs"]["height"] == 720
    assert g["2"]["inputs"]["type"] == "qwen_image"


def test_compose_wires_namespaced_refs_the_vae_and_the_cache_but_keeps_the_canvas():
    refs = [f"r{i}.png" for i in range(12)]
    g = graphs.qwen21_graph(Q, "p", 1, 1024, 576, refs=refs, node_spec=ENC_SPEC)
    enc = g["7"]["inputs"]
    keys = sorted(k for k in enc if k.startswith("images."))
    assert keys == sorted(f"images.image_{i}" for i in range(1, 11))   # capped at ten
    assert "image1" not in enc and enc["vae"] == ["3", 0]
    assert enc["resolution"] == 1024
    ks = g["9"]["inputs"]
    assert ks["latent_image"] == ["6", 0]          # the requested canvas, not ref 1's
    assert ks["model"] == ["5", 0] and g["5"]["class_type"] == "QwenImage21Cache"


def test_edit_starts_from_the_encode_latent_at_the_source_size():
    g = graphs.qwen21_graph(Q, "make the coat red", 1, 1024, 576,
                            refs=["src.png", "coat.png"], edit=True, node_spec=ENC_SPEC)
    assert g["9"]["inputs"]["latent_image"] == ["7", 2]
    assert "6" not in g
    assert g["7"]["inputs"]["resolution"] == 0
    assert g["20"]["inputs"]["image"] == "src.png"   # image_1 is the edit target


def test_edit_without_refs_is_just_t2i():
    g = graphs.qwen21_graph(Q, "p", 1, 512, 512, refs=[], edit=True)
    assert g["9"]["inputs"]["latent_image"] == ["6", 0]


def test_the_prompt_binds_each_staged_reference_by_position():
    spec = {"kind": "panel", "action": "Mira and Jonah argue in the barge",
            "cast": [{"name": "Mira"}, {"name": "Jonah"}],
            "refs": ["Mira's face sheet", "Jonah's face sheet", "the barge master plate"]}
    p = image_prompt.compose(spec, "qwen21")
    assert "<image1> is Mira's face sheet" in p and "<image3> is the barge master plate" in p
    # other families are untouched by the binding
    assert "<image1>" not in image_prompt.compose(spec, "krea2")
    # prose, not the bracketed SDXL contract
    assert "[STYLE]" not in p


def test_no_refs_no_binding():
    assert "<image1>" not in image_prompt.compose({"kind": "character", "name": "Mira"}, "qwen21")
