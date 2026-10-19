"""The browser's cue edit (src/lib/cueSheet.ts) is a transcription of
cue_sheet.apply_patch, pinned by a fixture this Python writes — a change here
that is not regenerated would leave the two engines disagreeing silently."""
import os
import subprocess
import sys

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


def test_cue_patch_golden_is_current():
    r = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "gen_cue_patch_golden.py"),
                        "--check"], capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
