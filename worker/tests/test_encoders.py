"""Encoder hygiene (ED-12): probe what the machine has, build its arguments,
and finish a failed hardware encode in software rather than failing the
render at its last step."""
import shutil
import subprocess
import types

import pytest

import encoders
import render_output as RO

LISTING = """Encoders:
 V..... = Video
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC (codec h264)
 V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 V....D hevc_videotoolbox    VideoToolbox H.265 Encoder (codec hevc)
 V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
"""


@pytest.fixture(autouse=True)
def fresh():
    encoders.reset()
    yield
    encoders.reset()


def test_the_listing_is_read_by_name(monkeypatch):
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: types.SimpleNamespace(stdout=LISTING))
    names = encoders.listed()
    assert {"libx264", "h264_videotoolbox", "hevc_videotoolbox", "h264_nvenc", "aac"} <= names
    assert "=" not in names and "Video" not in names


def test_a_family_needs_both_encoders_listed_and_one_real_encode(monkeypatch):
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: types.SimpleNamespace(stdout=LISTING))
    tried = []
    monkeypatch.setattr(encoders, "_works", lambda enc: tried.append(enc) or True)
    # NVENC lists h264 only here, so it is not a family; VideoToolbox is
    assert encoders.hardware_family() == "videotoolbox"
    assert tried == ["h264_videotoolbox"]
    # asked once per process
    assert encoders.hardware_family() == "videotoolbox" and tried == ["h264_videotoolbox"]


def test_a_listed_encoder_that_cannot_encode_is_no_family(monkeypatch):
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: types.SimpleNamespace(stdout=LISTING))
    monkeypatch.setattr(encoders, "_works", lambda enc: False)
    assert encoders.hardware_family() is None


def test_the_arguments_follow_the_family():
    h264 = RO.normalize({"format": "h264", "hardware": True, "quality": 18})
    nv = RO.video_args(h264, 1280, 720, family="nvenc")
    assert nv[:2] == ["-c:v", "h264_nvenc"] and "-cq" in nv and "-b:v" not in nv
    assert "-b:v" in RO.video_args(h264, 1280, 720, family="nvenc", nvenc_bv0=True)
    vt = RO.video_args(h264, 1280, 720, family="videotoolbox")
    assert vt[:2] == ["-c:v", "h264_videotoolbox"]
    assert vt[vt.index("-q:v") + 1] == str(RO.vt_quality(18)) == "64"
    assert "-realtime" not in vt, "a master is not a live stream"
    assert "-colorspace" in vt, "the tags the intermediates carry are restated"
    hevc = RO.video_args(RO.normalize({"format": "h265", "hardware": True}), 1280, 720,
                         family="videotoolbox")
    assert "hvc1" in hevc
    pr = RO.normalize({"format": "prores", "hardware": True, "quality": 3})
    assert RO.video_args(pr, 1280, 720, family="videotoolbox")[:4] == \
        ["-c:v", "prores_videotoolbox", "-profile:v", "3"]
    # no family, or one without this format: the software encoder, not a guess
    assert RO.video_args(pr, 1280, 720, family="nvenc")[:2] == ["-c:v", "prores_ks"]
    assert RO.video_args(h264, 1280, 720, family=None)[:2] == ["-c:v", "libx264"]


def test_the_crf_scale_maps_monotonically_onto_quality():
    qs = [RO.vt_quality(c) for c in range(14, 33)]
    assert qs == sorted(qs, reverse=True) and qs[0] <= 100 and qs[-1] >= 1


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_a_failed_hardware_encode_is_finished_in_software(tmp_path, monkeypatch):
    """Through the real binary: ask for NVENC on a machine that has none (this
    one, unless it has an NVIDIA card) — the encode fails, and the render's
    own final-encode step finishes it in software and says so."""
    if "h264_nvenc" in encoders.listed() and encoders._works("h264_nvenc"):
        pytest.skip("this machine really has NVENC")
    from handlers import render
    import sb
    notes = []
    monkeypatch.setattr(sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(sb, "job_progress", lambda jid, f, note=None, **k: notes.append(note))
    out = str(tmp_path / "o.mp4")
    spec = RO.normalize({"format": "h264", "hardware": True})
    used = {"encoder": RO.encoder(spec, "nvenc")}
    render._final_encode("j1", lambda va: ["-f", "lavfi", "-i", "testsrc=s=320x180:r=24:d=0.5"]
                         + va + [out], "final", spec, 320, 180, "nvenc", used)
    assert used == {"encoder": "libx264", "fallback": "h264_nvenc"}
    assert any("software" in (n or "") for n in notes)
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name",
                            "-of", "csv=p=0", out], capture_output=True, text=True).stdout
    assert probe.strip() == "h264"


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_a_software_failure_is_still_a_failure(tmp_path, monkeypatch):
    from handlers import render
    import media
    import sb
    monkeypatch.setattr(sb, "cancel_requested", lambda jid: False)
    spec = RO.normalize({"format": "h264"})
    with pytest.raises(media.FfmpegError):
        render._final_encode("j1", lambda va: ["-i", str(tmp_path / "missing.mp4")] + va
                             + [str(tmp_path / "o.mp4")], "final", spec, 320, 180, None,
                             {"encoder": "libx264"})


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
def test_videotoolbox_encodes_on_a_mac_that_has_it(tmp_path):
    if not all(e in encoders.listed() for e in encoders.FAMILIES["videotoolbox"]):
        pytest.skip("no VideoToolbox in this ffmpeg")
    for fmt, codec in (("h264", "h264"), ("h265", "hevc"), ("prores", "prores")):
        spec = RO.normalize({"format": fmt, "hardware": True})
        out = str(tmp_path / f"o.{RO.ext(spec)}")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                        "testsrc=s=320x180:r=24:d=0.5"]
                       + RO.video_args(spec, 320, 180, family="videotoolbox") + [out], check=True)
        got = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name",
                              "-of", "csv=p=0", out], capture_output=True, text=True).stdout
        assert got.strip() == codec, fmt
