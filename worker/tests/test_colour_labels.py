"""Labelling a picture's colour must never change it (media.COLOR_TAGS).

ffmpeg 7 made the output colour options negotiate: on a source with no label of
its own they convert the pixels instead of naming them. Uploads routinely have
none, so a timeline export shifted their colours on any machine with a current
ffmpeg — found when the open repo's CI moved to ffmpeg 8 and an overlap test
read 24.98 against a floor of 25. These run the real binary; every assertion
is about pixels, because the labels were right the whole time.
"""
import os
import re
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import media  # noqa: E402
from handlers import post, render  # noqa: E402

WORKER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                  reason="ffmpeg is not installed")
W, H = 320, 180
Y = W * H
PLANES = ((0, Y), (Y, Y + Y // 4), (Y + Y // 4, Y + Y // 2))
FULL = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709"


def _make(path, label="null", pix="yuv420p", frames=48):
    """Soft, slow colour fields: real colour in every plane and no hard chroma
    edge, so what a comparison reads is the colour and not the edges."""
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
         f"gradients=s={W}x{H}:r=24:d={frames / 24}:c0=0x9A3B1E:c1=0x1E5A9A:"
         "c2=0x3E8A3A:n=3:speed=0.01:seed=4",
         "-vf", f"scale=out_color_matrix=bt709:out_range=tv,format={pix},"
                "setparams=range=unknown:colorspace=unknown:color_primaries=unknown:"
                f"color_trc=unknown,{label}",
         "-c:v", "libx264", "-crf", "4", "-pix_fmt", pix, str(path)], check=True)
    return str(path)


def _frame(path, n):
    return subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"select=eq(n\\,{n})",
         "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
        capture_output=True, check=True).stdout


def _off(a, b):
    """Mean absolute difference, worst plane."""
    assert len(a) == len(b) == Y * 3 // 2
    return max(sum(abs(i - j) for i, j in zip(a[s:e], b[s:e])) / (e - s) for s, e in PLANES)


def _space(path):
    return subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=color_range,color_space", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True).stdout.strip()


@pytest.fixture
def unlabelled(tmp_path):
    src = _make(tmp_path / "src.mp4")
    assert "bt709" not in _space(src), "the fixture has to be unlabelled to test anything"
    return src


# -------------------------------------------------------------- the label ---
@needs_ffmpeg
def test_only_what_is_missing_is_filled_in(tmp_path, unlabelled):
    assert media.color_label(unlabelled) == FULL
    assert media.color_label(_make(tmp_path / "tagged.mp4", FULL)) == ""


@needs_ffmpeg
def test_a_source_that_declares_its_own_space_keeps_it(tmp_path):
    phone = _make(tmp_path / "phone.mp4",
                  "setparams=range=tv:colorspace=smpte170m")
    fill = media.color_label(phone)
    assert "colorspace" not in fill and "range" not in fill, fill


@needs_ffmpeg
def test_a_still_and_an_unreadable_file_get_no_label(tmp_path, unlabelled):
    png = str(tmp_path / "f.png")
    media.extract_frame(unlabelled, png, at_ms=0)
    assert media.color_label(png) == ""
    assert media.color_label(str(tmp_path / "missing.mp4")) == ""


# ------------------------------------------------ the encodes that use it ---
@needs_ffmpeg
def test_a_timeline_clip_keeps_its_colours(tmp_path, unlabelled, monkeypatch):
    monkeypatch.setattr(render, "log", lambda m: None)
    out = str(tmp_path / "out.mp4")
    render.render_clip_file(unlabelled, out, {"in_ms": 0, "out_ms": 2000, "ops": []},
                            width=W, height=H, fps=24, slot_ms=2000)
    assert _off(_frame(unlabelled, 24), _frame(out, 24)) < 1
    assert _space(out) == "tv,bt709"


@needs_ffmpeg
def test_a_post_pass_intermediate_keeps_its_colours(tmp_path, unlabelled):
    out = str(tmp_path / "out.mp4")
    media.transcode_chain(unlabelled, out)
    assert _off(_frame(unlabelled, 24), _frame(out, 24)) < 1
    assert _space(out) == "tv,bt709"


@needs_ffmpeg
@pytest.mark.parametrize("overlap", [0, 6])
def test_joined_windows_keep_their_colours(tmp_path, unlabelled, monkeypatch, overlap):
    monkeypatch.setattr(post.sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(post, "log", lambda m: None)
    out = str(tmp_path / "out.mp4")
    post._windowed({"id": "j"}, unlabelled, out,
                   lambda inp, outp, tag: shutil.copy(inp, outp),
                   out_px_per_frame=1000, label="t", budget=27 * 1000, overlap=overlap)
    for n in (5, 24, 40):
        assert _off(_frame(unlabelled, n), _frame(out, n)) < 1.5, (overlap, n)


@needs_ffmpeg
@pytest.mark.parametrize("label", ["null", FULL])
def test_a_freeze_holds_the_colour_of_the_frame_it_stops_on(tmp_path, monkeypatch, label):
    # The labelled case is the one that was wrong on EVERY ffmpeg: the still was
    # saved as RGB and went back through the other matrix.
    monkeypatch.setattr(render, "log", lambda m: None)
    src, out = _make(tmp_path / "src.mp4", label), str(tmp_path / "out.mp4")
    render.render_clip_file(
        src, out, {"in_ms": 0, "out_ms": 2000,
                   "ops": [{"op": "freeze", "at_ms": 1000, "dur_ms": 1000}]},
        width=W, height=H, fps=24, slot_ms=3000)
    held = _frame(src, 24)
    for n in (26, 36, 46):
        assert _off(held, _frame(out, n)) < 0.8, n


# ---------------------------------------------------------- the cache key ---
ASSET = {"b2_key": "library/a.mp4"}
PLAIN = {"in_ms": 0, "out_ms": 2000, "ops": []}
FROZEN = {**PLAIN, "ops": [{"op": "freeze", "at_ms": 500, "dur_ms": 500}]}


def test_a_machine_that_shifted_clips_renders_them_again(monkeypatch):
    key = lambda c: render.op_hash(ASSET, c, 24, 1280, 720)  # noqa: E731
    monkeypatch.setattr(media, "ffmpeg_converts_unlabelled", lambda: False)
    old_plain, old_frozen = key(PLAIN), key(FROZEN)
    monkeypatch.setattr(media, "ffmpeg_converts_unlabelled", lambda: True)
    assert key(PLAIN) != old_plain and key(FROZEN) != old_frozen


@pytest.mark.parametrize("line,converts", [
    ("ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright", False),
    ("ffmpeg version 6.0 Copyright", False),
    ("ffmpeg version 6.1.1-3ubuntu5 Copyright", False),
    ("ffmpeg version n7.1 Copyright", True),
    ("ffmpeg version 8.0.1-3ubuntu2 Copyright", True),
    ("ffmpeg version N-118000-gabcdef Copyright", True),
])
def test_which_ffmpeg_shifted_them(monkeypatch, line, converts):
    monkeypatch.setattr(media, "_ffmpeg_major", None)
    monkeypatch.setattr(media.subprocess, "run",
                        lambda *a, **k: subprocess.CompletedProcess(a, 0, line, ""))
    assert media.ffmpeg_converts_unlabelled() is converts


# ------------------------------------------------------------ the next one ---
def test_every_encode_that_labels_also_fills_in_the_source():
    """A new encode that takes the labels without `color_label` converts again,
    and nothing about the file it writes would say so."""
    spelled, uses = set(), {}
    for root, _, files in os.walk(WORKER):
        if os.sep + "tests" in root or ".venv" in root:
            continue
        for f in files:
            if not f.endswith(".py"):
                continue
            p = os.path.join(root, f)
            src = open(p, encoding="utf-8").read()
            rel = os.path.relpath(p, WORKER).replace(os.sep, "/")
            if '"-colorspace"' in src:
                spelled.add(rel)
            n = len(re.findall(r"\+ (?:media\.)?COLOR_TAGS|^\s*\+ COLOR_TAGS", src, re.M))
            if n:
                uses[rel] = n
    # media.py: a chain hop, and each piece of a join whose takes differ
    # render_output's input is always an intermediate that already carries them
    assert spelled == {"media.py", "render_output.py"}, spelled
    # render.py: the clip, which fills in its source; then the still, the freeze
    # join and the xfade, all over pieces that one labelled; and the black piece,
    # which has no colour to shift
    assert uses == {"media.py": 2, "handlers/post.py": 1, "handlers/render.py": 5}, uses
