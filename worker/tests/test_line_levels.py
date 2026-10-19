"""Recorded dialogue is levelled before H3 hears it (media.level_line_file).

Undertow EP01's block dialogue tracks measured from -21.9 to -37.8 dB in their
speech; H3 re-voices a reference near its own level, so the takes copied the
spread. Every staged line/exchange/voice clip, and every spine recording, is
seated at LINE_TARGET_LUFS with a static gain under a true-peak ceiling.
"""
import os
import shutil
import subprocess

import pytest

import media

SRC = open(os.path.join(os.path.dirname(__file__), "..", "handlers", "blocks.py")).read()
SPINE = open(os.path.join(os.path.dirname(__file__), "..", "dialogue_spine.py")).read()


def test_gain_seats_the_line_and_respects_the_peak_ceiling():
    assert media.line_gain_db(-36.1, -21.2) == 16.1
    assert media.line_gain_db(-21.0, -7.6) == 1.0
    # a hot peak caps the boost below the loudness target
    assert media.line_gain_db(-30.0, -4.0) == 2.5
    # never boost silence or an unmeasurable file
    assert media.line_gain_db(None, None) == 0.0
    assert media.line_gain_db(-70.0, -60.0) == 0.0
    assert media.line_gain_db(-60.0, -50.0) == media.LINE_GAIN_MAX_DB


def test_parse_loudness_reads_the_summary_not_the_running_meter():
    err = ("t: 0.1 M: -70.0 S: -70.0 I: -70.0 LUFS\n"
           "t: 3.0 M: -19.0 S: -20.0 I: -21.5 LUFS\n"
           "Summary:\n  Integrated loudness:\n    I:         -21.0 LUFS\n"
           "  True peak:\n    Peak:       -7.6 dBFS\n")
    assert media.parse_loudness(err) == (-21.0, -7.6)
    assert media.parse_loudness("") == (None, None)


def test_every_dialogue_staging_path_levels():
    assert '_stage_speech(va, jid, "line"' in SRC
    assert '_stage_speech(va, jid, "voice"' in SRC
    assert "media.level_line_file(lp)" in SPINE
    assert "spine|levelled|" in SPINE


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="needs ffmpeg")
def test_level_line_file_on_the_real_binary(tmp_path):
    p = tmp_path / "line.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "sine=frequency=1000:duration=3,volume=-12dB", str(p)], check=True)
    before, _ = media.loudness(str(p))
    g = media.level_line_file(str(p))
    after, tp = media.loudness(str(p))
    assert before < -26 and 5 < g < media.LINE_GAIN_MAX_DB
    assert abs(after - media.LINE_TARGET_LUFS) < 0.6
    assert tp <= media.LINE_TP_CEILING_DB + 0.3
