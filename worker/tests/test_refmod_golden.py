"""src/lib/refmods.ts is a transcription of worker/refmods.py (COSTU-25),
pinned by a fixture this Python writes. A change here that is not regenerated
would let the guided flow approve a source set the job then refuses."""
import os
import subprocess
import sys

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


def test_refmod_golden_is_current():
    r = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "gen_refmod_golden.py"),
                        "--check"], capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
