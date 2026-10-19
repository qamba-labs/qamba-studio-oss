"""The copy-concat assembly path, against the real binary.

Every piece comes out of ONE encoder with identical settings, so assembly is a
single `-c copy` concat — that claim is about ffmpeg's concat demuxer and only
ffmpeg can check it. What would break silently: a tail segment whose encoder
parameters drift from the clip pieces' (the concat "succeeds" and players
glitch at the seam), an audio-less piece in the list, a frame drifting in at
the joins (the bug the audio-strip in `_windowed` fixed one layer down).
"""
import os
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                reason="ffmpeg not installed")

W, H, FPS = 320, 180, 24
TAGS = ["-colorspace", "bt709", "-color_primaries", "bt709",
        "-color_trc", "bt709", "-color_range", "tv"]


def _piece(path, seconds, color):
    """Encoded the way render_clip_file's encode() encodes."""
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", f"color=c={color}:s={W}x{H}:r={FPS}",
         "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
         "-t", f"{seconds:.3f}",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
         "-preset", "veryfast"] + TAGS
        + ["-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", "48000",
           "-movflags", "+faststart", path],
        check=True)


def _frames(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v",
         "-count_frames", "-show_entries", "stream=nb_read_frames",
         "-of", "csv=p=0", path], capture_output=True, text=True, check=True)
    return int(out.stdout.strip())


def test_copy_concat_of_uniform_pieces_and_tail_is_frame_exact(tmp_path):
    a, b, tail = str(tmp_path / "a.mp4"), str(tmp_path / "b.mp4"), str(tmp_path / "t.mp4")
    _piece(a, 2.0, "red")
    _piece(b, 1.5, "blue")
    _piece(tail, 1.0, "black")     # the outro tail is just one more piece
    listf = str(tmp_path / "l.txt")
    with open(listf, "w") as f:
        for p in (a, b, tail):
            f.write(f"file '{p}'\n")
    out = str(tmp_path / "out.mp4")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                    "-i", listf, "-c", "copy", "-movflags", "+faststart", out],
                   check=True)
    assert _frames(out) == round((2.0 + 1.5 + 1.0) * FPS)
    # The tags rode the copy — the deliverable inherits them for free.
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v",
         "-show_entries", "stream=color_range,color_space", "-of", "csv=p=0", out],
        capture_output=True, text=True, check=True).stdout.strip()
    assert probe == "tv,bt709"


def test_transcode_chain_tags_and_keeps_quality(tmp_path):
    import media
    src = str(tmp_path / "raw.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", f"testsrc2=s={W}x{H}:r={FPS}:d=1",
         "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
         "-c:a", "aac", "-shortest", src], check=True)
    dst = str(tmp_path / "chain.mp4")
    media.transcode_chain(src, dst)
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "stream=codec_name,color_range,color_space", "-of", "csv=p=0", dst],
        capture_output=True, text=True, check=True).stdout
    assert "tv,bt709" in probe          # tagged
    assert "aac" in probe               # audio survived (stream-copied)


def _chain_size(tmp_path, src_h, tag, **kw):
    """A chain hop at `src_h` tall -> the height it comes out at."""
    import media
    src = str(tmp_path / f"in_{tag}.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi",
         "-i", f"testsrc2=s={round(src_h * 16 / 9 / 2) * 2}x{src_h}:r={FPS}:d=1",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", src], check=True)
    dst = str(tmp_path / f"out_{tag}.mp4")
    media.transcode_chain(src, dst, **kw)
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=height", "-of", "csv=p=0", dst],
        capture_output=True, text=True, check=True).stdout.strip()
    return int(out.split(",")[0])


def test_the_chain_cap_is_the_frame_the_render_is_going_to(tmp_path):
    """THE CAP WAS A CEILING ON THE WHOLE POST CHAIN, not a quality choice.

    Every ComfyUI pass writes through `transcode_chain`, and it squashed each
    one to 1080 tall — so a SeedVR2 restore to 3840x2112 came back 1962x1080
    and the body render fitted THAT to the timeline. A 4K master could only
    ever be a 1080p one resampled up, with the restore's own detail thrown
    away in between, and nothing anywhere said so.
    """
    assert _chain_size(tmp_path, 2112, "def") == 1080            # the old ceiling
    assert _chain_size(tmp_path, 2112, "uhd", cap_h=2160) == 2112  # …lifted
    # Still a CAP, not a resize: a taller source is brought down to it and a
    # shorter one is left exactly where it is.
    assert _chain_size(tmp_path, 2160, "cap", cap_h=1440) == 1440
    assert _chain_size(tmp_path, 720, "small", cap_h=2160) == 720


def test_the_default_is_what_every_render_below_1080_already_did(tmp_path):
    """No existing render may change: the body render fits to the timeline
    immediately, so under 1080 the extra rows genuinely were waste."""
    for h in (704, 720, 1080):
        assert _chain_size(tmp_path, h, f"same{h}") == h


def test_extract_sheet_pools_the_window_not_one_moment(tmp_path):
    """A source whose brightness ramps: the sheet's mean must sit near the
    window mean, where any single frame sits wherever it was caught. The
    black-cell trap is the reason for the overshoot: a 3x3 tile fed 8 frames
    pads the ninth BLACK and drags the pooled mean down by ~11%."""
    import media
    src = str(tmp_path / "ramp.mp4")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi",
         "-i", f"color=c=gray:s=64x64:r=24:d=4",
         "-vf", "geq=lum='40+40*T/4':cb=128:cr=128",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", src], check=True)
    png = str(tmp_path / "sheet.png")
    media.extract_sheet(src, png, in_ms=0, out_ms=4000)
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", png, "-vf",
         "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-f", "null", "-"],
        capture_output=True, text=True, check=True)
    yavg = float([l for l in out.stdout.splitlines() if "YAVG=" in l][0].split("=")[-1])
    # window mean of 40..80 ramp ≈ 60 (plus the yuv-limited offset the encode
    # applies uniformly); the midpoint frame would also read ~60 here, so the
    # discriminating assertion is the BLACK-CELL one: a padded sheet reads
    # ~53. Within 3 of the mean covers rate jitter but not a black ninth.
    assert abs(yavg - 60) < 5


# ---------------------------------------------------------------------------
# The join has to be SAMPLE-exact, not just frame-exact. A `-c copy` concat of
# the pieces' AAC carried every piece's encoder priming (and its last frame's
# padding) into the programme as audible samples: 21.3ms per join, 4.2s over a
# 149-clip cut, all of it under timestamps that still said the cut was on time.
# The frame-count test above passed throughout — it measures the picture.

SR = 48000


def _click_piece(path, slot_ms, color, click_at=0.1):
    """A piece the way render_clip_file makes one, fitted to a slot that is NOT
    a frame multiple (as real slots are): silence with one click `click_at`
    seconds in, so where the piece's sound landed can be read off the output."""
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", f"color=c={color}:s={W}x{H}:r={FPS}",
         "-f", "lavfi", "-i",
         f"aevalsrc=exprs='if(between(t\\,{click_at}\\,{click_at + 0.002})\\,0.9\\,0)':s={SR}:c=stereo",
         "-t", f"{slot_ms / 1000.0:.3f}",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
         "-preset", "veryfast"] + TAGS
        + ["-c:a", "aac", "-b:a", "192k", "-ac", "2", "-ar", str(SR),
           "-movflags", "+faststart", path],
        check=True)


def _pcm(path):
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-ac", "1",
                          "-ar", str(SR), "-f", "f32le", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype="<f4")


def _first_frames(path, colors):
    """-> {color: pts of the first frame showing it} (r/g/b dominant channel)."""
    import numpy as np
    def decode(mode):
        # every STORED frame once — the default output rate would duplicate one
        # to hold a constant rate across a join, and then frames and pts differ
        return subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-an", *mode, "-vf",
                               "scale=8:8,format=rgb24", "-f", "rawvideo", "-"],
                              capture_output=True)
    r = decode(["-fps_mode", "passthrough"])       # ffmpeg >= 5.1
    if r.returncode:
        r = decode(["-vsync", "passthrough"])      # the pod's 4.4
    out = r.stdout
    # `pts_time` since ffprobe 5; the pod's 4.4 calls it `pkt_pts_time`
    rows = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v",
                           "-show_entries", "frame=pts_time,pkt_pts_time", "-of", "csv=p=0",
                           path], capture_output=True, text=True, check=True).stdout.split()
    pts = [next(v for v in r.split(",") if v) for r in rows if r.strip(",")]
    frames = np.frombuffer(out, dtype=np.uint8).reshape(-1, 8, 8, 3).mean(axis=(1, 2))
    assert len(frames) == len(pts), (len(frames), len(pts))
    seen = {}
    for f, t in zip(frames, pts):
        c = ("red", "green", "blue")[int(np.argmax(f))]
        seen.setdefault(c, float(t))
    return {c: seen.get(c) for c in colors}


def test_the_join_is_sample_exact_on_the_timeline_clock(tmp_path):
    pytest.importorskip("numpy")
    from handlers import render
    slots = [2010, 1525, 404, 1717, 1000]            # ms; none a frame multiple but 1000
    colors = ["red", "green", "blue", "red", "green"]
    parts = []
    for k, (ms, col) in enumerate(zip(slots, colors)):
        p = str(tmp_path / f"p{k}.mp4")
        _click_piece(p, ms, col)
        parts.append((p, ms))
    out = str(tmp_path / "out.mp4")
    render._concat_exact("t", parts, out)

    x = _pcm(out)
    total = sum(slots) * SR // 1000
    # The whole programme is the slots' sum — at most the one AAC frame of
    # padding the single final encode adds at the very END (never between).
    assert total <= len(x) < total + 1024 + 1, (len(x), total)
    # Every piece's click is where its slot starts, not a join's worth later.
    start = 0
    for k, ms in enumerate(slots):
        want = start + int(0.1 * SR)
        lo, hi = start + int(0.05 * SR), start + int(0.15 * SR)
        got = lo + int(abs(x[lo:hi]).argmax())
        assert abs(got - want) <= int(0.003 * SR), (k, got - want)
        start += ms * SR // 1000
    # And the picture: piece k's first frame is on its slot too (a frame grid
    # away at most), not on the previous file's container length.
    firsts = _first_frames(out, ["green", "blue"])
    assert abs(firsts["green"] - 2.010) < 1.0 / FPS + 1e-3, firsts
    assert abs(firsts["blue"] - (2.010 + 1.525)) < 1.0 / FPS + 1e-3, firsts


def test_the_naive_copy_concat_is_what_drifted(tmp_path):
    """The control: the SAME pieces through a bare `-c copy` concat come back
    with every join's priming audible. If a future ffmpeg stops doing this the
    test says so, and `_concat_exact` is merely careful instead of necessary."""
    pieces = []
    for k, ms in enumerate([2010, 1525, 404, 1717]):
        p = str(tmp_path / f"n{k}.mp4")
        _click_piece(p, ms, "red")
        pieces.append((p, ms))
    listf = str(tmp_path / "l.txt")
    with open(listf, "w") as f:
        for p, _ms in pieces:
            f.write(f"file '{p}'\n")
    out = str(tmp_path / "naive.mp4")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                    "-i", listf, "-c", "copy", out], check=True)
    extra = len(_pcm(out)) - sum(ms for _p, ms in pieces) * SR // 1000
    if extra < (len(pieces) - 1) * 1024:
        pytest.skip(f"this ffmpeg joins AAC copies cleanly ({extra} extra samples)")
    assert extra >= (len(pieces) - 1) * 1024


def test_an_xfade_join_keeps_the_programme_length(tmp_path):
    """ED-2: a dissolve holds A's last frame and brings B in AT THE CUT, so the
    join is a + b long and B's sound starts where the timeline puts it — the
    audio lanes sit at absolute times and would otherwise drift by `d` per
    transition."""
    pytest.importorskip("numpy")
    from handlers import render
    a, b = str(tmp_path / "a.mp4"), str(tmp_path / "b.mp4")
    _click_piece(a, 2010, "red")
    _click_piece(b, 1525, "blue", click_at=0.8)
    pieces = [{"clip": {"id": "a"}, "file": a, "ms": 2010},
              {"clip": {"id": "b", "transition_in": {"type": "xfade", "dur_ms": 500}},
               "file": b, "ms": 1525}]
    out = str(tmp_path / "x.mp4")
    render._assemble_pairwise("t", pieces, 0, out)
    x = _pcm(out)
    total = (2010 + 1525) * SR // 1000
    assert total <= len(x) < total + 1024 + 1, (len(x), total)
    # b's click sits 0.8s into b, and b starts exactly at a's slot end
    want = 2010 * SR // 1000 + int(0.8 * SR)
    lo = want - int(0.05 * SR)
    got = lo + int(abs(x[lo:lo + int(0.1 * SR)]).argmax())
    assert abs(got - want) <= int(0.003 * SR), got - want
    # the picture is as long as the sound, red through the cut, blended across
    # the dissolve, blue after it
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0",
                                "-show_entries", "stream=duration", "-of", "csv=p=0", out],
                               capture_output=True, text=True).stdout.strip() or 0)
    assert abs(dur - 3.535) < 0.05, dur

    def rgb(t):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", out, "-frames:v", "1",
                              "-vf", "scale=8:8", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                             capture_output=True, check=True).stdout
        return raw[0], raw[2]
    r, bl = rgb(1.9)
    assert r > 150 and bl < 80, (r, bl)
    r, bl = rgb(2.26)
    assert 60 < r < 200 and 60 < bl < 200, (r, bl)
    r, bl = rgb(2.7)
    assert r < 80 and bl > 150, (r, bl)
