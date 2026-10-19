"""`comfy.fetch_output` must never hand back a graph's INPUT.

ComfyUI v0.37's core `LoadVideo` reports the file it loaded as a UI output of
type "input", and lists it before the SaveVideo node. The history entry below
is the real shape, read off the pod for an LMS pass (2026-09-23)."""
import io
import os

import pytest

import comfy

LMS_HISTORY = {
    "4": {"images": [{"filename": "qamba_lms_src.mp4", "subfolder": "", "type": "input"}],
          "animated": []},
    "20": {"images": [{"filename": "qamba_lms_00007_.mp4", "subfolder": "", "type": "output"}],
           "animated": []},
}


@pytest.fixture
def fetched(monkeypatch):
    urls = []

    def fake_urlopen(url, timeout=None):
        urls.append(url)
        return io.BytesIO(b"bytes of " + url.encode())
    monkeypatch.setattr(comfy.urllib.request, "urlopen", fake_urlopen)
    return urls


def test_all_keys_skips_the_loaders_input(tmp_path, fetched):
    dest = tmp_path / "out.mp4"
    got = comfy.fetch_output(LMS_HISTORY, list(LMS_HISTORY.keys()), str(dest))
    assert got == "qamba_lms_00007_.mp4"
    assert "type=input" not in fetched[0] and "type=output" in fetched[0]


def test_a_saved_file_beats_a_preview_whatever_the_order(tmp_path, fetched):
    outs = {"9": {"images": [{"filename": "ComfyUI_temp_1.png", "type": "temp"}]},
            "12": {"images": [{"filename": "sheet_00001_.png", "type": "output"}]}}
    assert comfy.fetch_output(outs, ["9", "12"], str(tmp_path / "a.png")) == "sheet_00001_.png"


def test_a_preview_is_still_taken_when_nothing_was_saved(tmp_path, fetched):
    outs = {"9": {"images": [{"filename": "ComfyUI_temp_1.png", "type": "temp"}]}}
    assert comfy.fetch_output(outs, ["9"], str(tmp_path / "a.png")) == "ComfyUI_temp_1.png"


def test_an_untyped_item_counts_as_saved(tmp_path, fetched):
    """Older nodes omit `type`; `/view` defaults it to output, and so do we."""
    outs = {"5": {"gifs": [{"filename": "clip_00001.mp4"}]}}
    assert comfy.fetch_output(outs, ["5"], str(tmp_path / "a.mp4")) == "clip_00001.mp4"


def test_only_an_input_is_a_failure_not_a_result(tmp_path, fetched):
    outs = {"4": {"images": [{"filename": "src.mp4", "type": "input"}]}}
    with pytest.raises(comfy.ComfyError):
        comfy.fetch_output(outs, ["4"], str(tmp_path / "a.mp4"))
    assert fetched == [], "an input must not even be downloaded"


def test_explicit_save_nodes_are_unchanged(tmp_path, fetched):
    """Callers that name their save node were never exposed; the first saved
    file of the first named node still wins."""
    outs = {"20": {"images": [{"filename": "a.mp4", "type": "output"},
                              {"filename": "b.mp4", "type": "output"}]},
            "21": {"images": [{"filename": "c.mp4", "type": "output"}]}}
    assert comfy.fetch_output(outs, ["20", "21"], str(tmp_path / "x.mp4")) == "a.mp4"
    assert os.path.getsize(tmp_path / "x.mp4") > 0
