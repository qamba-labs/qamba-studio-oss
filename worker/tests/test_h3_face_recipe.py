"""The H3 face pass's REFERENCE recipe (opt-in) — research/maestro2/finishing.md §3.2.

The standard recipe is the measured one and stays the default; these pin that
it is untouched, and that the reference recipe is what the note describes:
ref2va with a picture reference that is ALSO the tracker's identity, a restore
prompt in this studio's own words, the short schedule starting at sigma 0.692
over the ref2v 4-step distillation, crop 1.6, a uniform per-frame strength —
and one pass per face, each stitched onto the last. Validated against the
node schemas the pod itself published, because a graph whose shape is right
and whose input names are not fails at submit, minutes into a job.
"""
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import graphs  # noqa: E402
from handlers import post, render  # noqa: E402

HERE = os.path.dirname(__file__)
SCHEMAS = json.load(open(os.path.join(HERE, "fixtures", "pod_face_schemas.json")))["nodes"]
IDS = set(json.load(open(os.path.join(HERE, "fixtures", "pod_node_ids.json")))["ids"])

H3 = {
    "modes": {"i2v": {"checkpoint": "fl2va.safetensors"},
              "r2v": {"checkpoint": "ref2va.safetensors"}},
    "text_encoders": ["qwen3vl.safetensors"],
    "vae": "h3_video_vae.safetensors",
    "audio_vae": "h3_audio_vae.safetensors",
}
PLATE = "qamba_h3ref0_job.png"


def _ref(**kw):
    return graphs.h3_facefix_graph(H3, "clip.mp4", recipe="reference",
                                   reference_image=PLATE, **kw)


def _fallback(**kw):
    return graphs.h3_facefix_graph(H3, "clip.mp4", recipe="reference",
                                   reference_frame=17, **kw)


def _of(g, cls):
    return [n for n in g.values() if n["class_type"] == cls]


def _one(g, cls):
    got = _of(g, cls)
    assert len(got) == 1, f"expected exactly one {cls}, got {len(got)}"
    return got[0]


def _id(g, cls):
    for nid, n in g.items():
        if n["class_type"] == cls:
            return nid
    raise AssertionError(cls)


# -------------------------------------------------------------- schedule ---
NOTE_TABLE = {  # the note's own computed schedules at strength 0.75
    4: [0.6923, 0.6585, 0.6000, 0.4737, 0],
    6: [0.6835, 0.6618, 0.6316, 0.5870, 0.5143, 0.3750, 0],
    8: [0.6857, 0.6702, 0.6506, 0.6250, 0.5902, 0.5400, 0.4615, 0.3214, 0],
}


@pytest.mark.parametrize("steps", sorted(NOTE_TABLE))
def test_the_schedule_reproduces_the_notes_numbers(steps):
    got = [float(v) for v in graphs.face_restore_sigmas(steps).split(",")]
    assert len(got) == len(NOTE_TABLE[steps])
    for a, b in zip(got, NOTE_TABLE[steps]):
        assert abs(a - b) < 6e-5, (steps, got)


def test_the_default_string_is_the_four_step_recipe():
    assert graphs.face_restore_sigmas() == "0.6923, 0.6585, 0.6, 0.4737, 0"


def test_a_denoise_outside_the_schedule_raises():
    for bad in (0, -0.1, 1.5):
        with pytest.raises(ValueError, match="denoise"):
            graphs.face_restore_sigmas(4, bad)


# ------------------------------------------------------ the reference graph --
def test_standard_stays_the_default_recipe():
    assert graphs.H3_FACE_RECIPE_DEFAULT == "standard"
    assert render.POST_OPTS["h3face_recipe"] == "standard"
    g = graphs.h3_facefix_graph(H3, "clip.mp4")
    assert _one(g, "UNETLoader")["inputs"]["unet_name"] == "fl2va.safetensors"
    assert _of(g, "BasicScheduler") and not _of(g, "ManualSigmas")
    assert not _of(g, "LoadImage") and not _of(g, "ImageFromBatch")


def test_it_loads_ref2va_under_the_ref2v_turbo():
    g = _ref()
    assert _one(g, "UNETLoader")["inputs"]["unet_name"] == "ref2va.safetensors"
    lora = _one(g, "LoraLoaderModelOnly")["inputs"]
    assert lora["lora_name"] == graphs.H3_FACE_REF_TURBO
    assert lora["strength_model"] == graphs.H3_FACE_REF_TURBO_STRENGTH == 0.75
    assert lora["model"] == [_id(g, "UNETLoader"), 0]
    assert _one(g, "H3PerFrameDenoise")["inputs"]["model"] == \
        [_id(g, "LoraLoaderModelOnly"), 0]


def test_a_picked_adapter_stacks_above_the_distillation():
    g = _ref(loras=[("adapter.safetensors", 0.6)], turbo_strength=1.0)
    chain = sorted(_of(g, "LoraLoaderModelOnly"), key=lambda n: n["inputs"]["model"][0])
    names = {n["inputs"]["lora_name"]: n["inputs"] for n in chain}
    assert names[graphs.H3_FACE_REF_TURBO]["model"] == ["1", 0]
    assert names[graphs.H3_FACE_REF_TURBO]["strength_model"] == 1.0
    assert names["adapter.safetensors"]["model"][0] != "1"


def test_the_schedule_is_manual_and_starts_from_the_source_at_0692():
    g = _ref()
    assert not _of(g, "BasicScheduler")
    sig = _one(g, "ManualSigmas")
    assert sig["inputs"]["sigmas"] == graphs.face_restore_sigmas()
    assert _one(g, "SamplerCustomAdvanced")["inputs"]["sigmas"] == [_id(g, "ManualSigmas"), 0]
    assert _one(g, "KSamplerSelect")["inputs"]["sampler_name"] == "euler"
    # the patched model reaches the guider — the only consumer left
    assert _one(g, "BasicGuider")["inputs"]["model"] == [_id(g, "H3PerFrameDenoise"), 2]
    assert _one(_ref(steps=6), "ManualSigmas")["inputs"]["sigmas"] == \
        graphs.face_restore_sigmas(6)


def test_the_plate_is_picture_1_and_the_trackers_identity():
    g = _ref()
    load = _id(g, "LoadImage")
    assert _one(g, "LoadImage")["inputs"]["image"] == PLATE
    assert _one(g, "MiniMaxH3ReferenceToVideo")["inputs"]["ref_images.ref_image_0"] == [load, 0]
    track = _one(g, "H3FaceTrackCrop")["inputs"]
    assert track["identity_reference"] == [load, 0]
    assert track["identity_track"] is True
    assert track["absent_shots"] == "by_identity"


def test_with_no_plate_the_picture_is_the_tracks_own_scored_crop():
    g = _fallback()
    assert not _of(g, "LoadImage")
    pick = _one(g, "ImageFromBatch")["inputs"]
    assert pick == {"image": [_id(g, "H3FaceTrackCrop"), 0], "batch_index": 17, "length": 1}
    assert _one(g, "MiniMaxH3ReferenceToVideo")["inputs"]["ref_images.ref_image_0"] == \
        [_id(g, "ImageFromBatch"), 0]
    track = _one(g, "H3FaceTrackCrop")["inputs"]
    assert "identity_reference" not in track and "absent_shots" not in track


def test_the_recipes_own_crop_strength_prompt_and_feather():
    g = _ref()
    assert _one(g, "H3FaceTrackCrop")["inputs"]["crop_factor"] == 1.6
    d = _one(g, "H3PerFrameDenoise")["inputs"]
    assert (d["denoise_multiplier_small_face"], d["denoise_multiplier_large_face"]) == (1.0, 1.0)
    prompt = _one(g, "MiniMaxH3ReferenceToVideo")["inputs"]["prompt"]
    assert prompt == graphs.H3_FACE_REF_PROMPT
    assert "<Picture 1>" in prompt and "<Subject 1>" in prompt and "lip movement" in prompt
    assert _one(g, "H3FaceStitch")["inputs"]["feather_scales_with_crop"] is False


def test_the_audio_still_locks_and_the_delivered_track_is_the_sources():
    g = _ref()
    video = _id(g, "GetVideoComponents")
    assert _one(g, "VRGDG_MiniMaxH3AudioDrive")["inputs"]["source_audio"] == [video, 1]
    assert _one(g, "CreateVideo")["inputs"]["audio"] == [video, 1]


def test_a_missing_ref2va_checkpoint_or_an_unknown_recipe_raises():
    with pytest.raises(ValueError, match="ref2va"):
        graphs.h3_facefix_graph({**H3, "modes": {"i2v": H3["modes"]["i2v"]}}, "c.mp4",
                                recipe="reference", reference_image=PLATE)
    with pytest.raises(ValueError, match="unknown H3 face recipe"):
        graphs.h3_facefix_graph(H3, "c.mp4", recipe="sharpest")


# --------------------------------------------- against the pod's schemas ---
def _validate(g):
    """Every class is on the pod, every input is one its schema declares
    (an autogrow slot by its group), every required input is supplied, and
    every enum value is one the node lists."""
    for nid, node in g.items():
        cls = node["class_type"]
        assert cls in IDS, f"{nid}: the pod registers no {cls}"
        spec = SCHEMAS.get(cls)
        assert spec, f"no schema fixture for {cls}"
        req = (spec.get("input") or {}).get("required") or {}
        opt = (spec.get("input") or {}).get("optional") or {}
        for key, val in node["inputs"].items():
            group = key.split(".", 1)[0]
            assert key in req or key in opt or ("." in key and group in opt), \
                f"{cls}.{key} is not an input the node declares"
            sig = req.get(key) or opt.get(key)
            if sig and isinstance(sig[0], list) and sig[0] and not isinstance(val, list):
                assert val in sig[0], f"{cls}.{key}={val!r} is not one of {sig[0]}"
        missing = [k for k in req if k not in node["inputs"]]
        assert not missing, f"{cls} is missing required {missing}"


@pytest.mark.parametrize("build", [
    lambda: graphs.h3_facefix_graph(H3, "clip.mp4"),
    lambda: _ref(),
    lambda: _fallback(),
    lambda: _ref(has_audio=False, canvas=512, steps=8),
])
def test_every_face_graph_validates_against_the_pods_own_schemas(build):
    _validate(build())


# ----------------------------------------------------------- the applier ---
@pytest.fixture
def rig(monkeypatch, tmp_path):
    """The applier with ComfyUI, the bucket and the database stubbed: records
    every graph it builds and every file it stages."""
    rec = {"graphs": [], "staged": [], "unstaged": []}
    monkeypatch.setattr(post, "_require_nodes", lambda *n: rec.setdefault("nodes", n))
    monkeypatch.setattr(post, "_combo_values",
                        lambda node, field: (graphs.H3_FACE_REF_TURBO, "other.safetensors"))
    monkeypatch.setattr(post, "log", lambda m: None)
    import resolve as R
    monkeypatch.setattr(R, "load_map", lambda: {R.TIER: {"models": {"minimax-h3": H3}}})
    monkeypatch.setattr(post.media, "has_audio", lambda p: True)
    monkeypatch.setattr(post.media, "b2_get",
                        lambda key, local: open(local, "wb").write(b"png"))
    monkeypatch.setattr(post.sb, "asset_by_id",
                        lambda aid: {"id": aid, "b2_key": f"refs/{aid}.png"})

    def stage(local, prefix, jid):
        name = f"{prefix}_{jid}{os.path.splitext(local)[1]}"
        rec["staged"].append((name, os.path.basename(local)))
        return name
    monkeypatch.setattr(post, "_stage_for_comfy", stage)
    monkeypatch.setattr(post, "_unstage", lambda name: rec["unstaged"].append(name))
    monkeypatch.setattr(post, "_run_graph", lambda job, g: rec["graphs"].append(g) or {"o": 1})

    def out(job, outputs, dst, cap_h=None):
        open(dst, "wb").write(b"mp4")
        return dst
    monkeypatch.setattr(post, "_comfy_out", out)
    monkeypatch.setattr(post, "_windowed",
                        lambda job, src, dst, run, **kw: run(src, dst, ""))
    # The grid conform (to_h3_grid) is pinned in test_h3_face_grid.py against real
    # ffmpeg; here the clip is taken as on the grid, so these tests stay about passes.
    monkeypatch.setattr(post.media, "probe", lambda p: {"fps": 24})
    monkeypatch.setattr(post, "to_h3_grid", lambda inp, out, fps=24: (inp, 39, 39))
    from handlers import images
    monkeypatch.setattr(images, "_node_spec", lambda cls: None)
    rec["src"] = str(tmp_path / "src.mp4")
    open(rec["src"], "wb").write(b"src")
    rec["dst"] = str(tmp_path / "dst.mp4")
    return rec


def test_one_pass_per_face_each_on_the_last_ones_output(rig):
    post.apply_h3_facefix({"id": "job"}, rig["src"], rig["dst"], seed=7,
                          recipe="reference", faces=["a1", "a2"])
    assert len(rig["graphs"]) == 2
    g1, g2 = rig["graphs"]
    assert _one(g1, "LoadImage")["inputs"]["image"] == "qamba_h3ref0_job.png"
    assert _one(g2, "LoadImage")["inputs"]["image"] == "qamba_h3ref1_job.png"
    assert _one(g1, "RandomNoise")["inputs"]["noise_seed"] == 7
    assert _one(g2, "RandomNoise")["inputs"]["noise_seed"] == 8
    # the second pass reads what the first one wrote, never the source again
    clips = [s for s in rig["staged"] if s[0].startswith("qamba_h3face")]
    assert clips[0][1] == "src.mp4"
    assert clips[1][1] == "dst.mp4.face0.mp4"
    # every staged name carries the job id, and every one is unstaged
    assert all("job" in n for n, _ in rig["staged"])
    assert sorted(rig["unstaged"]) == sorted(n for n, _ in rig["staged"])
    assert os.path.exists(rig["dst"])
    assert not os.path.exists(rig["dst"] + ".face0.mp4")
    assert "ManualSigmas" in rig["nodes"] and "LoadImage" in rig["nodes"]


def test_with_no_plates_it_scores_the_sharpest_frame(rig, monkeypatch):
    monkeypatch.setattr(post.media, "sharpest_frame_index", lambda path: 11)
    post.apply_h3_facefix({"id": "job"}, rig["src"], rig["dst"], recipe="reference")
    (g,) = rig["graphs"]
    assert _one(g, "ImageFromBatch")["inputs"]["batch_index"] == 11
    assert "ImageFromBatch" in rig["nodes"]


def test_the_standard_recipe_ignores_face_plates(rig):
    post.apply_h3_facefix({"id": "job"}, rig["src"], rig["dst"], faces=["a1"])
    (g,) = rig["graphs"]
    assert _of(g, "BasicScheduler") and not _of(g, "LoadImage")
    assert not [s for s in rig["staged"] if s[0].startswith("qamba_h3ref")]


def test_the_reference_recipe_ignores_the_standard_denoise(rig):
    post.apply_h3_facefix({"id": "job"}, rig["src"], rig["dst"], recipe="reference",
                          faces=["a1"], denoise=0.25)
    (g,) = rig["graphs"]
    assert not _of(g, "BasicScheduler")
    assert _one(g, "ManualSigmas")["inputs"]["sigmas"] == graphs.face_restore_sigmas()


def test_a_missing_distillation_raises_before_anything_is_staged(rig, monkeypatch):
    monkeypatch.setattr(post, "_combo_values", lambda node, field: ("other.safetensors",))
    with pytest.raises(RuntimeError, match="h3-image-turbo"):
        post.apply_h3_facefix({"id": "job"}, rig["src"], rig["dst"], recipe="reference",
                              faces=["a1"])
    assert not rig["staged"] and not rig["graphs"]


def test_an_unknown_recipe_raises_rather_than_rendering_the_other_one():
    with pytest.raises(RuntimeError, match="unknown H3 face recipe"):
        post.apply_h3_facefix({"id": "x"}, "in.mp4", "out.mp4", recipe="nicer")


def test_at_most_five_faces_are_refined(rig):
    post.apply_h3_facefix({"id": "job"}, rig["src"], rig["dst"], recipe="reference",
                          faces=[f"a{i}" for i in range(8)])
    assert len(rig["graphs"]) == graphs.H3_FACE_MAX_FACES == 5


# ------------------------------------------------------ finding the plates --
def test_face_plates_follow_the_ref_plan_and_never_take_a_turnaround(monkeypatch):
    plan = [
        {"purpose": "location", "entry_id": "loc"},
        {"purpose": "character", "entry_id": "ada", "role": "turnaround"},
        {"purpose": "character", "entry_id": "bo"},        # a variant, no own face
        {"purpose": "character", "entry_id": "cy"},        # no face anywhere
        {"purpose": "character", "entry_id": "ada"},       # cast twice
    ]
    faces = {"ada": "ada-face", "parent-of-bo": "parent-face"}
    calls = []

    def get(q):
        calls.append(q)
        if q.startswith("generation_blocks?id=eq.blk"):
            return [{"ref_plan": plan}]
        if q.startswith("bible_assets?entry_id=eq."):
            eid = q.split("eq.", 1)[1].split("&", 1)[0]
            assert "role=eq.face" in q and "slot=lt.90" in q
            return [{"asset_id": faces[eid]}] if eid in faces else []
        if q.startswith("bible_entries?id=eq.bo"):
            return [{"doc": {"variant_of": "parent-of-bo"}}]
        if q.startswith("bible_entries?"):
            return [{"doc": {}}]
        raise AssertionError(q)
    monkeypatch.setattr(post.sb, "get", get)
    assert post.face_plates_for_block("blk") == ["ada-face", "parent-face"]
    assert post.face_plates_for_block("blk", limit=1) == ["ada-face"]
    assert post.face_plates_for_block(None) == []


# -------------------------------------------------- the setting and the key --
ASSET = {"b2_key": "blocks/b1.mp4"}
CLIP = {"in_ms": 0, "out_ms": 4000, "ops": []}
ON = {"h3_facefix": True}


def test_the_recipe_reaches_the_pass_and_the_standard_denoise_does_not():
    ref = {**render.POST_OPTS, "h3face_recipe": "reference", "h3face_denoise": 0.25}
    assert render._post_params(None, ref)["h3_facefix"] == {"recipe": "reference"}
    std = {**render.POST_OPTS, "h3face_denoise": 0.25}
    assert render._post_params(None, std)["h3_facefix"] == {"denoise": 0.25}
    assert "h3_facefix" not in render._post_params(None, render.POST_OPTS)


def test_the_standard_recipe_keeps_every_cache_key_it_had():
    without = {k: v for k, v in render.POST_OPTS.items() if k != "h3face_recipe"}
    assert render.op_hash(ASSET, CLIP, 24, 1280, 704, ON, opts=render.POST_OPTS) == \
        render.op_hash(ASSET, CLIP, 24, 1280, 704, ON, opts=without)


def test_the_reference_recipe_re_keys_face_clips_only():
    ref = {**render.POST_OPTS, "h3face_recipe": "reference"}
    base = render.op_hash(ASSET, CLIP, 24, 1280, 704, ON, opts=render.POST_OPTS)
    assert render.op_hash(ASSET, CLIP, 24, 1280, 704, ON, opts=ref) != base
    grain = {"grain": True}
    assert render.op_hash(ASSET, CLIP, 24, 1280, 704, grain, opts=ref) == \
        render.op_hash(ASSET, CLIP, 24, 1280, 704, grain, opts=render.POST_OPTS)
    # a denoise the recipe never reads cannot re-render anything
    assert render.op_hash(ASSET, CLIP, 24, 1280, 704, ON,
                          opts={**ref, "h3face_denoise": 0.25}) == \
        render.op_hash(ASSET, CLIP, 24, 1280, 704, ON, opts=ref)
    # a redrawn face plate does
    with_face = {**CLIP, "face_refs": ["plate-1"]}
    assert render.op_hash(ASSET, with_face, 24, 1280, 704, ON, opts=ref) != \
        render.op_hash(ASSET, CLIP, 24, 1280, 704, ON, opts=ref)


def test_face_refs_are_resolved_only_for_the_reference_recipe(monkeypatch):
    monkeypatch.setattr(post, "face_plates_for_block", lambda bid: [f"{bid}-face"])
    clip = {"id": "c", "block_id": "b"}
    ref = {**render.POST_OPTS, "h3face_recipe": "reference"}
    assert render._with_face_refs(clip, ON, render.POST_OPTS) is clip
    assert render._with_face_refs(clip, {"grain": True}, ref) is clip
    assert render._with_face_refs(clip, ON, ref)["face_refs"] == ["b-face"]


def test_the_clip_render_hands_its_plates_to_the_pass(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(render, "source_window", lambda src, dst, clip, **kw: None)
    monkeypatch.setattr(render, "render_clip_file", lambda *a, **kw: None)
    monkeypatch.setattr(post, "apply_chain",
                        lambda job, src, dst, ops, **kw: seen.update(kw["params"]) or dst)
    params = render._post_params(None, {**render.POST_OPTS, "h3face_recipe": "reference"})
    render.render_clip_with_post(
        str(tmp_path / "in.mp4"), str(tmp_path / "out.mp4"),
        {"in_ms": 0, "out_ms": 1000, "face_refs": ["p1", "p2"]},
        width=1280, height=704, fps=24, chain=ON, params=params)
    assert seen["h3_facefix"] == {"recipe": "reference", "faces": ["p1", "p2"]}
