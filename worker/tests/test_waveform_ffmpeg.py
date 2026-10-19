"""Waveform peaks, through the real ffmpeg, and the bucket length that lets
the timeline draw a clip's OWN window of them.

The browser draws `peaks[start / bucket_ms .. end / bucket_ms]` for a clip
(src/lib/waveform.ts), so a wrong bucket length does not fail — it slides the
whole waveform against the sound, worst at the end of the file. These pin the
length against a file whose one loud event is at a known time, and pin the
fallback derivation the browser uses for older assets to the SAME cases its
own test carries (`waveform.test.ts`).

Skipped when ffmpeg is absent, so a laptop without it still runs the suite.
"""
import shutil
import subprocess
import tempfile
import os

import pytest

import media

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None,
                                reason="ffmpeg not installed")


def _burst_wav(path, total_s, burst_at_s, burst_s=0.1):
    """Near-silence with one loud tone burst starting at `burst_at_s`."""
    expr = (f"0.9*sin(2*PI*440*t)*between(t,{burst_at_s},{burst_at_s + burst_s})"
            f"+0.001*sin(2*PI*50*t)")
    r = subprocess.run(
        ["ffmpeg", "-hide_banner", "-v", "error", "-y", "-f", "lavfi",
         "-i", f"aevalsrc='{expr}':s=48000:d={total_s}", "-c:a", "pcm_s16le", path],
        capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


@pytest.mark.parametrize("total_s,burst_at_s", [(10.0, 7.3), (10.3, 9.9), (61.7, 44.2)])
def test_the_loud_bucket_is_where_the_sound_is(total_s, burst_at_s):
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "burst.wav")
        _burst_wav(path, total_s, burst_at_s)
        peaks, bucket_ms = media.waveform(path)
    assert len(peaks) == media.PEAK_BUCKETS
    assert bucket_ms and bucket_ms > 0
    first_loud = next(i for i, p in enumerate(peaks) if p > 0.5)
    # The first loud bucket starts within one bucket of the burst.
    assert abs(first_loud * bucket_ms - burst_at_s * 1000) <= bucket_ms + 1


def test_the_bucket_length_is_the_decoded_one_not_duration_over_count():
    # 10.3s decodes to 82,400 samples at 8 kHz: per = 51 (6.375 ms). The
    # probed length over the count would say 6.4375 ms — 100 ms of drift by
    # the end of the file, which is the error the stored value removes.
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.wav")
        _burst_wav(path, 10.3, 5.0)
        _, bucket_ms = media.waveform(path)
    assert bucket_ms == pytest.approx(6.375)


def test_waveform_peaks_is_still_the_list_alone():
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "t.wav")
        _burst_wav(path, 2.0, 1.0)
        peaks = media.waveform_peaks(path)
    assert isinstance(peaks, list) and len(peaks) == media.PEAK_BUCKETS


def _derived_bucket_ms(asset_ms):
    """The browser's fallback (`peakBucketMs` without a stored value),
    written out from the same arithmetic `media.waveform` uses."""
    samples = round(asset_ms * media.PEAK_RATE_HZ / 1000)
    per = max(1, samples // media.PEAK_BUCKETS)
    return per * 1000 / media.PEAK_RATE_HZ


# The SAME cases as waveform.test.ts's "matches the worker's arithmetic".
@pytest.mark.parametrize("asset_ms,expected", [
    (10000, 6.25), (10300, 6.375), (174880, 109.25), (180000, 112.5), (150, 0.125),
])
def test_the_browser_fallback_is_the_worker_arithmetic(asset_ms, expected):
    assert _derived_bucket_ms(asset_ms) == pytest.approx(expected)
