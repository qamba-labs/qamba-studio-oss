"""The committed layer-geometry fixtures must still be what the Python emits.

`src/lib/layerGeometry.ts` is pinned to `layer_geometry.py` through
`src/lib/__fixtures__/layer_geometry.json`. A change to the Python fails HERE
until the fixture is regenerated, and the regenerated fixture then fails the
TypeScript until the twin is brought along — neither language can move alone.
"""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def test_the_committed_fixtures_match_the_python():
    r = subprocess.run(
        [sys.executable, os.path.join(ROOT, "scripts", "gen_layer_golden.py"), "--check"],
        capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, (
        f"{r.stdout}{r.stderr}\n"
        "layer_geometry.py changed and the golden fixture did not. Run:\n"
        "  python3 scripts/gen_layer_golden.py\n"
        "and bring src/lib/layerGeometry.ts along.")
