"""`dialogue_audio: "track"` — one block-length recording with every staged
line at its own moment (Undertow pilot, 2026-09-23).

On the reference path H3 PDD treats a line's stated offset as advisory: told
0.7s, lines began 2.6-4.9s in and lost their tails; b9 said its second line
straight after its first and again in its own shot. A track carries the timing
in the audio itself, so these pin (1) where each clip lands on the RENDER
clock, (2) what the compiler tells H3 about it, and (3) the file ffmpeg builds.
"""
import os
import shutil
import subprocess
import wave

import pytest

import h3_prompt as H
from handlers import blocks as B


def _slots():
    return [{"slot": 1, "kind": "line", "name": "Sato", "text": "Then get me an Okafor.",
             "shot_idx": 1, "order": 1, "at_ms": 1617, "dur_ms": 2115, "asset_id": "a1"},
            {"slot": 2, "kind": "line", "name": "Sato", "text": "Engineer Okafor. I need your brother.",
             "shot_idx": 2, "order": 2, "at_ms": 700, "dur_ms": 2847, "asset_id": "a2"}]


def test_each_clip_lands_on_the_render_clock():
    beats = [{"duration_ms": 5615}, {"duration_ms": 8147}]
    got = [(s["order"], pos) for s, pos in B._track_positions(_slots(), beats, 917)]
    # shot 1's at_ms already carries the warmup; shot 2 opens at warmup + 5615
    assert got == [(1, 1617), (2, 917 + 5615 + 700)]


def _track_slot():
    lines = [{"speaker": "Director Helene Sato", "line": "Then get me an Okafor.", "shot_idx": 1,
              "order": 1, "at_ms": 1617, "track_ms": 1617, "asset_id": "a1"},
             {"speaker": "Director Helene Sato", "line": "Engineer Okafor. I need your brother.",
              "shot_idx": 2, "order": 2, "at_ms": 700, "track_ms": 7232, "asset_id": "a2"}]
    return {"slot": 1, "kind": "exchange", "track": True, "lines": lines,
            "start": {"shot_idx": 1, "at_ms": 0}}


def test_the_compiler_declares_the_track_and_its_timing():
    beats = [{"action": "Sato studies the map", "camera": "a close-up", "duration_ms": 5615,
              "start_ms": 0,
              "meta": {"cast": ["Director Helene Sato"]},
              "dialogue": [{"speaker": "Director Helene Sato", "line": "Then get me an Okafor."}]},
             {"action": "Sato turns to the wall", "camera": "a medium shot", "duration_ms": 8147,
              "start_ms": 5615,
              "meta": {"cast": ["Director Helene Sato"]},
              "dialogue": [{"speaker": "Director Helene Sato",
                            "line": "Engineer Okafor. I need your brother."}]}]
    out = H.compile_block(
        render_ms=14679, warmup_ms=917, aspect="16:9", style="cinematic", medium="film",
        beats=beats, cast=[{"name": "Director Helene Sato", "identity_line": "a woman with a silver bob"}],
        environment={"name": "Tideworks control room"}, mode="r2v",
        ref_slots=[{"kind": "character", "name": "Director Helene Sato", "slot": 1}],
        audio_refs=[_track_slot()])
    text = str(out)
    assert "recorded dialogue track, exactly as long as the target video itself" in text
    assert "at 1.6 seconds" in text and "at 7.2 seconds" in text
    assert "from its first frame to its last" in text and "silences stay free of speech" in text
    assert "audio reuse" in out["summary"]
    assert text.count("lip-synced to <Audio 1>") == 2        # each line binds to the track


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs ffmpeg")
def test_the_track_is_the_render_length_with_each_line_at_its_moment(tmp_path, monkeypatch):
    inp = tmp_path / "input"
    inp.mkdir()
    for n in ("l1.wav", "l2.wav"):
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-t", "0.5",
                        "-i", "sine=frequency=440:sample_rate=24000", str(inp / n)], check=True)
    monkeypatch.setattr(B, "COMFY_ROOT", str(tmp_path))
    monkeypatch.setattr(B.media, "b2_put", lambda *a, **k: None)
    monkeypatch.setattr(B.sb, "register_asset", lambda *a, **k: {"id": "track-asset"})

    class Plan:
        warmup_f, render_f = 22, 125
    beats = [{"duration_ms": 2000}, {"duration_ms": 2256}]
    slots = [dict(_slots()[0], at_ms=1000), dict(_slots()[1], at_ms=500)]
    slot, name = B._build_dialogue_track(slots, ["l1.wav", "l2.wav"], beats, Plan, "jid1",
                                         {"id": "blk"}, "proj")
    assert name == "neon_dtrack_jid1_0.wav" and slot["asset_id"] == "track-asset"
    assert slot["kind"] == "exchange" and slot["track"] and len(slot["lines"]) == 2
    with wave.open(str(inp / name)) as w:
        rate, n = w.getframerate(), w.getnframes()
        pcm = w.readframes(n)
    total_ms = B.h3_timing.frames_to_ms(125)
    assert abs(n / rate * 1000 - total_ms) < 25
    import array
    x = array.array("h", pcm)

    def rms(t0, t1):
        seg = x[int(t0 * rate / 1000):int(t1 * rate / 1000)]
        return (sum(v * v for v in seg) / max(1, len(seg))) ** 0.5
    warm = B.h3_timing.frames_to_ms(22)
    second = warm + 2000 + 500
    assert rms(1050, 1450) > 1000 and rms(second + 50, second + 450) > 1000   # the lines
    assert rms(200, 900) < 50 and rms(1600, second - 100) < 50                # silence between

