"""`voice_timbre` and `voice_timbre_max_ms` — the voice-reference arms of the
dialogue A/B, both off by default.

The question the owner asked (2026-09-26): full recorded speech vs speech given
as a reference vs NO audio reference, where the voice is only described in
words — plus a community tip that a timbre clip should be about 4 s. The first
two already had switches (`dialogue_audio`, `el_dialogue`); a block's timbre
reference did not: it came from the stored plan or not at all, and every spine
block planned before 52620b0 carries none. These pin the two switches and the
one property that makes `cast` safe to use in an A/B — it changes the audio
references and nothing else.
"""
import inspect
import os
import shutil
import subprocess

import pytest

import handlers.blocks as B
from tests.test_timbre_fallback import _speaking_block


# ---------------------------------------------------------------- the mode --
@pytest.mark.parametrize("value,mode", [
    (None, "plan"), (True, "plan"), ("plan", "plan"), ("weird", "plan"),
    (False, "off"), ("off", "off"), ("OFF", "off"), ("none", "off"), ("false", "off"),
    ("cast", "cast"), (" Cast ", "cast"),
])
def test_timbre_mode_reads_the_flag(value, mode):
    params = {} if value is None else {"voice_timbre": value}
    assert B.timbre_mode(params) == mode


def test_unset_is_the_stored_plan():
    assert B.timbre_mode({}) == "plan"


# ------------------------------------------------------------ the entries --
PLAN = [
    {"purpose": "character", "name": "Jonah", "asset_id": "jo-face"},
    {"purpose": "voice", "name": "Jonah", "asset_id": "jo-voice"},
    {"purpose": "environment", "name": "Cabin", "asset_id": "cabin"},
]


def test_plan_is_the_stored_plan_unchanged():
    assert B.timbre_entries(PLAN, [], "plan") == PLAN


def test_off_drops_only_the_voices_and_keeps_picture_order():
    out = B.timbre_entries(PLAN, [], "off")
    assert [e["asset_id"] for e in out] == ["jo-face", "cabin"]


def test_cast_adds_the_derived_voices_the_plan_lacks_and_nothing_else():
    derived = [{"purpose": "character", "name": "Mira", "asset_id": "mi-face"},
               {"purpose": "voice", "name": "Jonah", "asset_id": "jo-voice"},
               {"purpose": "voice", "name": "Mira", "asset_id": "mi-voice"}]
    out = B.timbre_entries(PLAN, derived, "cast")
    # the stored pictures are exactly what they were: a derived PICTURE never
    # rides along, and a voice already on the plan is not staged twice
    assert out[:3] == PLAN
    assert [e["asset_id"] for e in out[3:]] == ["mi-voice"]


def test_cast_on_a_plan_with_no_voices(monkeypatch):
    """The Undertow case: a spine block planned with no timbre entries."""
    block, ctx = _speaking_block(monkeypatch, locked=False)
    derived = B.ref_plan_for(block, ctx)
    stored = [e for e in derived if e["purpose"] != "voice"]
    out = B.timbre_entries(stored, derived, "cast")
    assert [e["name"] for e in out if e["purpose"] == "voice"] == ["Jonah", "Mira"]
    assert [e for e in out if e["purpose"] != "voice"] == stored


# ---------------------------------------------------------------- the cap --
def test_no_cap_no_cut():
    assert B.timbre_cap_args("a.wav", "b.wav", 9000, None) is None
    assert B.timbre_cap_args("a.wav", "b.wav", 9000, 0) is None
    assert B.timbre_cap_args("a.wav", "b.wav", 9000, "x") is None


def test_a_clip_already_under_the_cap_is_left_whole():
    assert B.timbre_cap_args("a.wav", "b.wav", 3600, 4000) is None
    assert B.timbre_cap_args("a.wav", "b.wav", 4000, 4000) is None


def test_a_long_clip_is_cut_at_the_cap_with_a_fade():
    args = B.timbre_cap_args("a.wav", "b.wav", 9500, 4000)
    assert args[args.index("-t") + 1] == "4.000"
    af = args[args.index("-af") + 1]
    assert af == "afade=t=out:st=3.940:d=0.060"
    assert args[-1] == "b.wav" and args[1] == "a.wav"


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="needs the ffmpeg binary")
def test_the_cut_against_the_real_binary(tmp_path):
    src, dst = str(tmp_path / "v.wav"), str(tmp_path / "c.wav")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                    "sine=frequency=220:sample_rate=24000:duration=7", "-ac", "1", src],
                   check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y"] + B.timbre_cap_args(src, dst, 7000, 4000),
                   check=True)
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                "-of", "csv=p=0", dst], capture_output=True, text=True).stdout)
    assert abs(dur - 4.0) < 0.02
    assert os.path.getsize(dst) > 0


# -------------------------------------------------------------- the wiring --
def test_both_flags_are_block_flags():
    assert "voice_timbre" in B._BLOCK_FLAGS
    assert "voice_timbre_max_ms" in B._BLOCK_FLAGS
    p = B._block_params({"voice_timbre": "off", "voice_timbre_max_ms": 4000})
    assert p["voice_timbre"] == "off" and p["voice_timbre_max_ms"] == 4000


def _mp_src():
    return inspect.getsource(B.handle_master_pass)


def test_the_staging_loop_walks_the_decided_entries():
    src = _mp_src()
    assert "for entry in _entries:" in src
    assert "timbre_entries(block.get(\"ref_plan\"), _derived, _timbre)" in src
    assert "for entry in (block.get(\"ref_plan\") or []):" not in src


def test_cast_derivation_writes_nothing():
    """`recompute_refs` writes the fresh plan back to the row; `cast` must not —
    it is an A/B arm, and the episode's own block is not its to change."""
    src = _mp_src()
    i = src.index("_timbre = timbre_mode(params)")
    window = src[i:src.index("for entry in _entries:")]
    assert "ref_plan_for(" in window
    assert "sb.patch" not in window and "sb.insert" not in window
    assert "locked=False" in window


def test_every_staged_timbre_clip_goes_through_the_cap():
    src = _mp_src()
    assert '_cap_timbre(_stage_speech(va, jid, "voice"' in src
    assert 'params.get("voice_timbre_max_ms")' in src
    # a recorded LINE is never capped: it carries words the shot needs
    assert '_cap_timbre(_stage_speech(va, jid, "line"' not in src
