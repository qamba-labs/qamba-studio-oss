"""Every cost the worker books uses a category the ledger accepts.

`cost_ledger.category` is checked by the database, and `sb.record_cost`
swallows the 400 with one printed line — so a category outside the list is
spend that silently never reaches the ledger or `jobs.cost_usd`. Measured on
2026-09-23: handle_image_gen booked hosted images as "image" since 9d99e4b,
and not one hosted image render (GPT Image, Nano Banana, Seedream) was ever
booked; the pod log read `record_cost failed: 400 ... cost_ledger`."""
import ast
import glob
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def allowed_categories():
    """The newest migration that defines the category check wins."""
    found = None
    for path in sorted(glob.glob(os.path.join(ROOT, "supabase", "migrations", "*.sql"))):
        sql = open(path, encoding="utf-8").read()
        for m in re.finditer(r"category\b[^;]*?check\s*\(\s*category\s+in\s*\(([^)]*)\)", sql, re.I | re.S):
            found = set(re.findall(r"'([^']+)'", m.group(1)))
    assert found, "no cost_ledger category check found in the migrations"
    return found


def booked_categories():
    """(file, line, category) for every literal category passed to record_cost."""
    out = []
    for path in glob.glob(os.path.join(ROOT, "worker", "**", "*.py"), recursive=True):
        if "/tests/" in path or "/.venv/" in path:
            continue
        tree = ast.parse(open(path, encoding="utf-8").read())
        for node in ast.walk(tree):
            if (isinstance(node, ast.Call) and getattr(node.func, "attr", getattr(node.func, "id", None)) == "record_cost"
                    and len(node.args) >= 3 and isinstance(node.args[2], ast.Constant)):
                out.append((os.path.relpath(path, ROOT), node.lineno, node.args[2].value))
    return out


def test_every_booked_category_is_one_the_ledger_accepts():
    ok = allowed_categories()
    booked = booked_categories()
    assert booked, "found no record_cost calls — the scanner is broken"
    bad = [b for b in booked if b[2] not in ok]
    assert not bad, f"categories the ledger rejects (spend never booked): {bad}; allowed: {sorted(ok)}"


def test_hosted_images_are_booked_as_api_generation():
    assert any(f.endswith("handlers/images.py") and c == "api_generation" for f, _, c in booked_categories())
