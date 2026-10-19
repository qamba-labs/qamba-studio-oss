"""`layer_geometry` measured against the binary it claims to describe.

The module is ffmpeg's rounding rules written out — `-2`, `rotw`, the aspect
fit, `overlay`'s even alignment — and the TypeScript twin is pinned to it by a
golden fixture. A rounding rule can only be pinned by building the thing and
measuring it, so every case here runs the real filter and compares sizes and
positions to the pixel. The layers are solid red on black, so where a layer
landed is read off the output as the bounding box of its red pixels.
"""
import shutil
import subprocess

import pytest

import compositor
import layer_geometry as LG

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


def _dims(chain, w, h):
    # `format=rgb24` straight after the source: on ffmpeg 4.4 (the pod's) and 6.1
    # (CI's) the `color` source rounds an odd size to the chroma grid when it is
    # negotiated as yuv420p, so the odd cases measured a 1282x700 input, not
    # 1283x701. A decoded file keeps its size on every version; rgb keeps this one.
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-f", "lavfi", "-i",
         f"color=c=red:s={w}x{h}:r=24:d=0.1,format=rgb24,{chain}",
         "-show_entries", "stream=width,height", "-of", "csv=p=0"],
        check=True, capture_output=True, text=True).stdout.strip()
    a, b = out.split(",")
    return int(a), int(b)


@pytest.mark.parametrize("w,h,s", [(1280, 704, 0.5), (864, 480, 0.37), (1280, 720, 0.25),
                                   (720, 1280, 0.61), (1283, 701, 1.5), (640, 360, 0.9)])
def test_scaled_is_what_the_scale_filter_builds(w, h, s):
    assert LG.scaled(w, h, s) == _dims(f"scale='trunc(iw*{s}/2)*2':-2", w, h)


@pytest.mark.parametrize("w,h,deg", [(1280, 720, 5), (472, 260, 17), (640, 360, -30),
                                     (864, 480, 90), (1337, 751, 45), (100, 60, 179.5)])
def test_rotated_is_the_canvas_the_rotate_filter_builds(w, h, deg):
    chain = (f"format=yuva420p,rotate={deg}*PI/180:c=none"
             f":ow='rotw({deg}*PI/180)':oh='roth({deg}*PI/180)'")
    assert LG.rotated(w, h, deg) == _dims(chain, w, h)


@pytest.mark.parametrize("cw,ch", [(704, 704), (1280, 704), (400, 900), (1001, 333), (1280, 720)])
def test_fit_decrease_is_the_fitted_crop_window(cw, ch):
    assert LG.fit_decrease(cw, ch, 1280, 720) == _dims(
        "scale=1280:720:force_original_aspect_ratio=decrease", cw, ch)


def _red_box(path, W, H):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-frames:v", "1",
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         check=True, capture_output=True).stdout
    xs, ys = [], []
    for y in range(H):
        row = raw[y * W * 3:(y + 1) * W * 3]
        for x in range(W):
            if row[3 * x] > 150 and row[3 * x + 1] < 90 and row[3 * x + 2] < 90:
                xs.append(x)
                ys.append(y)
    return (min(xs), min(ys), max(xs) - min(xs) + 1, max(ys) - min(ys) + 1) if xs else None


@pytest.mark.parametrize("lw,lh,s,tx,ty", [(320, 180, 0.5, 0, 0), (320, 180, 1.0, 37, -21),
                                           (200, 120, 0.8, -150, 40), (320, 180, 1.3, 0, 0)])
def test_an_overlay_lands_on_the_placed_rect(tmp_path, lw, lh, s, tx, ty):
    W, H = 320, 180
    lay = {"file": "", "t_ms": 0, "ms": 200, "scale": s, "tx": tx, "ty": ty}
    fc = ";".join([compositor.layer_chain("1:v", lay, "ly"),
                   compositor.overlay("0:v", "ly", lay, "out")])
    out = str(tmp_path / "o.mp4")
    subprocess.run(["ffmpeg", "-v", "error", "-y",
                    "-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r=24:d=0.2",
                    "-f", "lavfi", "-i", f"color=c=red:s={lw}x{lh}:r=24:d=0.2",
                    "-filter_complex", fc, "-map", "[out]", "-c:v", "libx264",
                    "-pix_fmt", "yuv444p", "-crf", "0", out], check=True)
    p = LG.place(W, H, lw, lh, scale=s, tx=tx, ty=ty)
    x0, y0 = max(0, p["x"]), max(0, p["y"])
    x1, y1 = min(W, p["x"] + p["bw"]), min(H, p["y"] + p["bh"])
    got = _red_box(out, W, H)
    assert got is not None
    # the placed rect, clipped to the frame, is where the red is — to a pixel
    # of chroma bleed at the edge
    for a, b in zip(got, (x0, y0, x1 - x0, y1 - y0)):
        assert abs(a - b) <= 1, (got, (x0, y0, x1 - x0, y1 - y0))
