"""The memory preflight: calibrated on this pod's own OOMs, twinned with the
desktop's memoryBudget.ts through one golden fixture.

The measured cases are the point. A 294-frame 1280x736 edit OOM'd once and
fitted on a retry (tight); a 311-frame PDD block fitted alone and died beside a
9GB voice engine (tight); a 702-frame pass streams weights to system RAM
(stream); an ordinary block is comfortable (ok). A threshold that moves any of
those is a recalibration, and should be done on purpose.
"""
import json
import os
import subprocess
import sys

import memory_budget as MB

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURE = os.path.join(HERE, "..", "src", "lib", "__fixtures__", "memory_budget_cases.json")


def test_the_golden_fixture_is_what_this_module_computes():
    # The TypeScript suite reads the same file; drift in either twin fails one.
    r = subprocess.run([sys.executable, os.path.join(HERE, "memory_budget.py"),
                        "--golden", "--check"], capture_output=True, text=True)
    assert r.returncode == 0, "memory_budget_cases.json is stale — rerun --golden"


def _pod(frames, w=1280, h=704, images=0, ref_video_frames=()):
    return MB.pod_check("minimax-h3-pdd", w, h, frames, images=images,
                        ref_video_frames=ref_video_frames, card_gb=96)


def test_the_measured_pod_cases_land_where_they_did():
    assert _pod(294, 1280, 736, ref_video_frames=(294,))["verdict"] == "tight"
    assert _pod(311, images=7)["verdict"] == "tight"
    assert _pod(702)["verdict"] == "stream"
    assert _pod(243, images=5)["verdict"] == "ok"


def test_a_pass_that_is_not_ok_should_have_the_card_to_itself():
    assert not MB.needs_card_alone(_pod(243, images=5))
    assert MB.needs_card_alone(_pod(311, images=7))
    assert MB.needs_card_alone(_pod(702))
    assert not MB.needs_card_alone(None)


def test_only_h3_is_claimed_on_the_pod():
    assert MB.pod_check("krea2", 1024, 1024, 1, card_gb=96) is None
    assert MB.pod_check("ltx-25", 1280, 704, 241, card_gb=96) is None


def test_an_estimate_is_never_over():
    fp = MB.footprint("wan14b", 1920, 1080, 241, weights_gb=30, slice_gb=8)
    assert MB.judge(fp, 8)["verdict"] == "tight"


def test_the_block_cap_is_the_models_or_a_shorter_one_the_machine_asked_for():
    assert MB.block_cap_ms(15000, {}) == 15000
    assert MB.block_cap_ms(15000, {"hw_max_content_ms": 6200}) == 6200
    # A machine cannot buy a pass past the model's own ceiling.
    assert MB.block_cap_ms(15000, {"hw_max_content_ms": 40000}) == 15000
    assert MB.block_cap_ms(15000, {"hw_max_content_ms": "junk"}) == 15000


def test_legal_frames_walk_the_models_grid_down():
    assert MB.legal_frames(17, 5, 5, 60)[:3] == [56, 39, 22]
    assert MB.legal_frames(8, 1, 1, 30) == [25, 17, 9, 1]


def test_the_submit_time_shape_is_read_off_an_h3_graph():
    g = {"1": {"class_type": "UNETLoader",
               "inputs": {"unet_name": "minimax_h3_ref2va_int8_convrot.safetensors"}},
         "2": {"class_type": "MiniMaxH3ReferenceToVideo",
               "inputs": {"width": 1280, "height": 704, "length": 243}},
         "3": {"class_type": "LoadImage", "inputs": {"image": "a.png"}}}
    assert MB.graph_shape(g) == ("minimax-h3", 1280, 704, 243, 1, ())
    assert MB.graph_shape({"1": {"class_type": "EmptyLatentImage",
                                 "inputs": {"width": 512, "height": 512}}}) is None


def test_describe_is_one_line():
    line = MB.describe(_pod(702))
    assert line.startswith("memory stream:") and "\n" not in line


def test_the_fixture_cases_are_the_ones_the_docstring_cites():
    names = [c["name"] for c in json.load(open(FIXTURE))]
    assert any("294-frame edit" in n for n in names)
    assert any("702-frame" in n for n in names)
