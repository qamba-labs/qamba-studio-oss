"""The master's -1 dBTP ceiling (`mix.MASTER_LIMITER`), through the real ffmpeg.

Two claims only the binary can settle: a sum that goes over full scale comes
out at the ceiling (true peak, not sample peak — hence the 4x oversampling),
and ordinary programme passes untouched. The trap this pins: `alimiter`'s
auto-level is ON by default and puts back the gain it removed, so without
`level=0` there is no ceiling at all.

Skipped when ffmpeg is absent, like test_audio_fx_ffmpeg.py.
"""
import re
import shutil
import subprocess

import pytest

import mix

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


def _measure(src_filter, af):
    err = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-f", "lavfi", "-i", src_filter,
         "-af", f"{af},ebur128=peak=true", "-f", "null", "-"],
        capture_output=True, text=True, timeout=120).stderr
    i = float(re.findall(r"I:\s*(-?[\d.]+)\s*LUFS", err)[-1])
    p = float(re.findall(r"Peak:\s*(-?[\d.]+)\s*dBFS", err)[-1])
    return i, p


HOT = "sine=f=997:d=4:sample_rate=48000,volume=14,aformat=channel_layouts=stereo:sample_fmts=flt"
NORMAL = "sine=f=997:d=4:sample_rate=48000,volume=2,aformat=channel_layouts=stereo:sample_fmts=flt"


def test_a_sum_over_full_scale_is_held_at_the_ceiling():
    _i0, p0 = _measure(HOT, "anull")
    assert p0 > 0.0                                   # the fixture really is over
    _i, p = _measure(HOT, mix.MASTER_LIMITER)
    assert p <= mix.MASTER_TP_DB + 0.15


def test_ordinary_programme_is_untouched():
    i0, p0 = _measure(NORMAL, "anull")
    i, p = _measure(NORMAL, mix.MASTER_LIMITER)
    assert p0 < mix.MASTER_TP_DB
    assert abs(i - i0) < 0.1 and abs(p - p0) < 0.1


def _impulse_through(af, sr=48000, secs=3, at=48000):
    """An impulse at sample `at` of a stereo float stream through `af`: (where it lands, output length)."""
    import struct
    pcm = bytearray(secs * sr * 2 * 4)
    struct.pack_into("<ff", pcm, at * 8, 0.5, 0.5)
    out = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(sr), "-ac", "2", "-i", "-",
                          "-af", af, "-f", "f32le", "-ar", str(sr), "-ac", "2", "-"],
                         input=bytes(pcm), capture_output=True, timeout=120).stdout
    left = struct.unpack("<%df" % (len(out) // 4), out)[0::2]
    return max(range(len(left)), key=lambda i: abs(left[i])), len(left)


def test_the_master_lands_on_its_own_clock():
    # alimiter's lookahead delays its output by `attack`; uncompensated, the
    # capped master sat 5 ms behind its picture and its own stems (EP01 v2).
    # The impulse must come out on the sample it went in on, and the stream
    # must keep its length — the render's `-t` would otherwise cut the tail.
    k, n = _impulse_through(mix.MASTER_LIMITER)
    assert k == 48000
    assert n == 3 * 48000


def test_the_limiter_does_not_auto_level():
    # the default (level=1) would divide by `limit` afterwards and raise the
    # whole programme by 1 dB — a gain stage wearing a limiter's name
    assert "level=0" in mix.MASTER_LIMITER
