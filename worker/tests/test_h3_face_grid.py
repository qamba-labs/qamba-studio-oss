"""The H3 face pass conforms its input to H3's 17n+5 grid itself, and cuts the result back.

On a 48-frame window of Undertow b27 (2026-09-26) the pack's own padding (48 -> 56 inside the graph) came back as a
block of coloured noise over the face's last ~10 frames, in both finishing orders and with the face pass alone.
`to_h3_grid` pads by cloning the last frame (the sound with silence), so the graph never pads; `cut_to_frames` restores
the clip's own length. The LMS pass has always done the same (`lms_frames`).
"""
import ast
import os
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from handlers import post  # noqa: E402

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is not installed")


def _numbered(path, frames, audio=True):
    args = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x32:r=24"]
    if audio:
        args += ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"]
    args += ["-frames:v", str(frames), "-vf", "geq=lum='if(lt(X,32),mod(N,128)*2,floor(N/128)*64)':cb=128:cr=128",
             "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p"]
    if audio:
        args += ["-c:a", "aac", "-t", f"{frames / 24:.4f}"]
    subprocess.run(args + [path], check=True)


def _lumas(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
                         capture_output=True, check=True).stdout
    fs = 64 * 32 * 3 // 2
    return [round(raw[k * fs] / 2) + 128 * round(raw[k * fs + 48] / 64) for k in range(len(raw) // fs)]


def _audio_s(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration",
                          "-of", "csv=p=0", path], capture_output=True, text=True).stdout.strip()
    return float(out or 0)


@needs_ffmpeg
def test_an_off_grid_clip_is_padded_with_its_last_frame_and_cut_back(tmp_path):
    src, grid_out, back = str(tmp_path / "s.mp4"), str(tmp_path / "g.mp4"), str(tmp_path / "b.mp4")
    _numbered(src, 48)
    path, n, grid = post.to_h3_grid(src, grid_out)
    assert (path, n, grid) == (grid_out, 48, 56)
    got = _lumas(grid_out)
    assert got[:48] == list(range(48)) and got[48:] == [47] * 8
    assert abs(_audio_s(grid_out) - 56 / 24) < 0.05              # the sound covers the padded length
    post.cut_to_frames(grid_out, back, n)
    assert _lumas(back) == list(range(48))
    assert abs(_audio_s(back) - 2.0) < 0.03


@needs_ffmpeg
def test_an_on_grid_clip_is_left_alone(tmp_path):
    src = str(tmp_path / "s.mp4")
    _numbered(src, 39, audio=False)                               # 17*2 + 5
    assert post.to_h3_grid(src, str(tmp_path / "g.mp4")) == (src, 39, 39)
    assert not os.path.exists(tmp_path / "g.mp4")


@needs_ffmpeg
def test_a_silent_clip_stays_silent(tmp_path):
    src, grid_out = str(tmp_path / "s.mp4"), str(tmp_path / "g.mp4")
    _numbered(src, 48, audio=False)
    post.to_h3_grid(src, grid_out)
    assert _audio_s(grid_out) == 0 and len(_lumas(grid_out)) == 56


def test_the_face_pass_conforms_every_window_before_the_graph():
    src = open(post.__file__).read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "apply_h3_facefix")
    body = ast.get_source_segment(src, fn)
    assert "to_h3_grid(inp" in body and "cut_to_frames(final, outp, n" in body
