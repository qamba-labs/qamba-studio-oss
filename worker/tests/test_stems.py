"""D/M/E stems from the timeline render (COSTU-59): each stem graph processes
every clip exactly as the master does, sums only its own lanes, and sinks the
rest — so the three stems add back up to the master's pre-encode sum."""
import shutil
import subprocess

import pytest

import mix


def test_stem_of_reads_the_column_then_the_lane():
    assert mix.stem_of({"stem": "music", "name": "whatever"}) == "music"
    assert mix.stem_of({"kind": "video", "name": "V1"}) == "dialogue"
    assert mix.stem_of({"kind": "audio", "name": "Music 2"}) == "music"
    assert mix.stem_of({"kind": "audio", "name": "Ambience"}) == "effects"
    assert mix.stem_of({"kind": "audio", "name": "Dialogue"}) == "dialogue"
    assert mix.stem_of({"kind": "audio", "name": "A3"}) == "effects"


def test_every_label_is_consumed_exactly_once_per_graph():
    fparts = ["[1:a]anull[a1]", "[2:a]anull[a2]", "[3:a]anull[a3]"]
    amaps, roles = ["[a1]", "[a2]", "[a3]"], ["music", "effects", "music"]
    g = mix.stem_graphs("[0:a]anull[a0]", fparts, amaps, roles, has_base=True)
    for stem, fc in g.items():
        for lab in ("[a0]", "[a1]", "[a2]", "[a3]"):
            # produced once (by its fragment) and consumed once (sum or sink)
            assert fc.count(lab) == 2, (stem, lab)
    assert "[a1][a3]amix=inputs=2" in g["music"]
    assert g["dialogue"].endswith("[a0]amix=inputs=1:normalize=0:duration=longest,apad[stem]")


def test_a_stem_with_no_source_is_none():
    g = mix.stem_graphs("", ["[1:a]anull[a1]"], ["[a1]"], ["music"], has_base=False)
    assert g["dialogue"] is None and g["effects"] is None and g["music"]


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_the_stems_sum_back_to_the_master(tmp_path):
    ins = []
    for i, f in enumerate((220, 330, 440, 550)):
        p = tmp_path / f"s{i}.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                        f"sine=frequency={f}:duration=2:sample_rate=48000", str(p)], check=True)
        ins += ["-i", str(p)]
    fparts = [f"[{i}:a]volume=-6dB[a{i}]" for i in (1, 2, 3)]
    amaps, roles = ["[a1]", "[a2]", "[a3]"], ["music", "effects", "effects"]
    base = "[0:a]volume=-3dB[a0]"
    master = ";".join([base] + fparts + ["[a0][a1][a2][a3]amix=inputs=4:normalize=0[m]"])

    def render(fc, label, out):
        subprocess.run(["ffmpeg", "-v", "error"] + ins + ["-filter_complex", fc, "-map",
                        label, "-ac", "1", "-t", "2", "-f", "f32le", str(out)], check=True)
        import array
        a = array.array("f")
        a.frombytes(out.read_bytes())
        return a

    m = render(master, "[m]", tmp_path / "m.raw")
    parts = [render(fc, "[stem]", tmp_path / f"{k}.raw")
             for k, fc in mix.stem_graphs(base, fparts, amaps, roles, has_base=True).items()]
    n = min(len(m), *(len(p) for p in parts))
    err = max(abs(m[i] - sum(p[i] for p in parts)) for i in range(0, n, 97))
    assert err < 1e-4


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
def test_a_stem_whose_sources_end_early_is_still_the_timeline_s_length(tmp_path):
    """EP01 v2 (COSTU-59): the effects cues sat at 7:02-9:48 of a 21:44 cut and the
    effects stem came out 587 s long. The stem graph pads; the render's -t bounds it."""
    ins = []
    for i, dur in enumerate((6, 1)):                     # [0] the picture's 6 s, [1] a 1 s cue
        p = tmp_path / f"s{i}.wav"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                        f"sine=frequency={220 * (i + 1)}:duration={dur}:sample_rate=48000", str(p)],
                       check=True)
        ins += ["-i", str(p)]
    base = "[0:a]anull[a0]"
    fparts = ["[1:a]adelay=2000|2000[a1]"]               # the cue plays 2-3 s
    graphs = mix.stem_graphs(base, fparts, ["[a1]"], ["effects"], has_base=True)
    out = tmp_path / "effects.wav"
    subprocess.run(["ffmpeg", "-v", "error"] + ins + ["-filter_complex", graphs["effects"],
                    "-map", "[stem]", "-t", "6.000", str(out)], check=True)
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                "-of", "csv=p=0", str(out)], capture_output=True, text=True).stdout)
    assert abs(dur - 6.0) < 0.01, dur
