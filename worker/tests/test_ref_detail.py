"""Reference detail on PDD r2v (research/maestro2/h3-core.md §2.2): diffusers'
official preparation — a 2048 px short edge, upscaling included, each axis
rounded to 32 on its own — as an opt-in block param while its A/B runs."""
import ast

import pytest

from handlers import blocks as B


def test_the_size_is_diffusers_own():
    assert B.ref_detail_size(1024, 1024) == (2048, 2048)          # face plate, upscaled
    assert B.ref_detail_size(768, 1344) == (2048, 3584)           # portrait sheet
    assert B.ref_detail_size(2316, 2694) == (2048, 2368)          # turnaround: 4,736 rows
    assert B.ref_detail_size(5394, 1542) == (7168, 2048)          # coverage sheet
    for w, h in [(1280, 704), (997, 1511)]:
        tw, th = B.ref_detail_size(w, h)
        assert tw % 32 == 0 and th % 32 == 0 and min(tw, th) == 2048


@pytest.mark.parametrize("slot,identity,everything", [
    ({"kind": "character", "role": "turnaround"}, True, True),
    ({"kind": "look", "role": "prop"}, True, True),
    ({"kind": "environment", "role": "coverage"}, False, True),
    ({"kind": "scene_ref", "role": "storyboard"}, False, True),
    ({"kind": "look", "role": "look"}, False, True),
])
def test_which_pictures_each_setting_covers(slot, identity, everything):
    assert B.ref_detail_wants("max_identity", slot) is identity
    assert B.ref_detail_wants("max_all", slot) is everything
    assert B.ref_detail_wants("match", slot) is False


def test_the_node_is_told_to_keep_the_detail():
    g = {"1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {"ref_image_size": "match"}},
         "2": {"class_type": "KSampler", "inputs": {}}}
    assert B._set_ref_image_size(g, "max") == 1
    assert g["1"]["inputs"]["ref_image_size"] == "max" and "ref_image_size" not in g["2"]["inputs"]


def test_the_master_pass_resizes_before_it_submits_and_only_on_pdd_r2v():
    src = open("handlers/blocks.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    assert "_pdd_row(block_model)" in body and 'mode == "r2v"' in body
    assert body.index("_prepare_ref_detail(") < body.index("resolved = R.resolve(")
    assert body.index('_set_ref_image_size(resolved["graph"], "max")') < body.index(
        'pid = comfy.submit(resolved["graph"])')


def test_the_flag_rides_the_block_params():
    assert "ref_detail" in B._BLOCK_FLAGS


def test_a_staged_picture_is_resized_in_place(tmp_path, monkeypatch):
    PIL = pytest.importorskip("PIL.Image")
    (tmp_path / "input").mkdir()
    PIL.new("RGB", (768, 1344), (200, 40, 40)).save(tmp_path / "input" / "a.png")
    PIL.new("RGB", (1280, 704), (40, 40, 200)).save(tmp_path / "input" / "b.png")
    monkeypatch.setattr(B, "COMFY_ROOT", str(tmp_path))
    n = B._prepare_ref_detail(["a.png", "b.png"],
                              [{"kind": "character"}, {"kind": "environment"}], "max_identity")
    assert n == 1
    assert PIL.open(tmp_path / "input" / "a.png").size == (2048, 3584)
    assert PIL.open(tmp_path / "input" / "b.png").size == (1280, 704)   # a place stays at match
