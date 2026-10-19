"""The master pass trims a render to its content window without losing a frame.

It used one output-side `-ss {trim_start_ms/1000:.3f}` for both streams, and 22 warmup frames print as
0.917 — past frame 22's own 0.91667 — so every take began on frame 23 and delivered one content frame
fewer than its plan (89 of 90 on a frame-numbered clip). `media.content_cut_args` cuts the picture by
frame INDEX and the sound at the plan's own milliseconds, so the picture gains its first frame and a
locked or spine block's sound is exactly where it was.
"""
import ast
import os
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import h3_timing  # noqa: E402
import media  # noqa: E402
from handlers import blocks  # noqa: E402

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is not installed")


def test_the_args_cut_each_stream_on_its_own_clock():
    a = media.content_cut_args(22, 90, 917, 3750)
    assert a[a.index("-vf") + 1] == "trim=start_frame=22:end_frame=112,setpts=PTS-STARTPTS"
    assert a[a.index("-af") + 1] == "atrim=start=0.917000:duration=3.750000,asetpts=PTS-STARTPTS"
    assert "-ss" not in a and "-t" not in a
    assert "-af" not in media.content_cut_args(22, 90, 917, 3750, audio=False)


def test_the_master_pass_uses_it_and_prints_no_seek():
    src = open(blocks.__file__).read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "handle_master_pass")
    body = ast.get_source_segment(src, fn)
    assert "media.content_cut_args(plan.warmup_f, plan.content_f, plan.trim_start_ms" in body
    assert '"-ss"' not in body


def _numbered(path, frames, audio=True):
    """A clip whose frame number is written in its luma — the low seven bits doubled on the left half, the
    rest on the right (one byte cannot hold a 15 s render's frame count) — with a tone under it."""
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
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
                          "stream=duration", "-of", "csv=p=0", path], capture_output=True, text=True).stdout
    return float(out.strip() or 0)


@needs_ffmpeg
@pytest.mark.parametrize("content_ms", [3750, 8327, 4000, 13750])
def test_a_take_keeps_every_content_frame_and_its_sound(tmp_path, content_ms):
    plan = h3_timing.plan_block(content_ms)
    raw, out = str(tmp_path / "raw.mp4"), str(tmp_path / "take.mp4")
    _numbered(raw, plan.render_f)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", raw]
                   + media.content_cut_args(plan.warmup_f, plan.content_f, plan.trim_start_ms, plan.trim_ms)
                   + ["-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", out], check=True)
    got = _lumas(out)
    assert len(got) == plan.content_f
    assert got[0] == plan.warmup_f                      # the first CONTENT frame, not the one after it
    assert got[-1] == plan.warmup_f + plan.content_f - 1
    assert abs(_audio_s(out) - plan.trim_ms / 1000) < 0.03   # an AAC frame is 21 ms


@needs_ffmpeg
def test_the_old_shared_seek_really_did_drop_the_first_frame(tmp_path):
    """The measurement the fix rests on, kept so the reason cannot quietly stop being true."""
    plan = h3_timing.plan_block(3750)
    raw, out = str(tmp_path / "raw.mp4"), str(tmp_path / "old.mp4")
    _numbered(raw, plan.render_f, audio=False)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", raw, "-ss", f"{plan.trim_start_ms / 1000:.3f}",
                    "-t", f"{plan.trim_ms / 1000:.3f}", "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p",
                    out], check=True)
    got = _lumas(out)
    # ffmpeg 8 delivers one frame fewer; the pod's 4.4 fills the gap by showing frame 23 twice. Either way
    # the first CONTENT frame is gone.
    assert got[0] == plan.warmup_f + 1 and plan.warmup_f not in got
