"""gc_sweep must see EVERY asset row. PostgREST caps a response at max_rows
(1000 here) whatever it asks for and says nothing about the rest, and the
sweep manifests — and a week later deletes — every bucket object its
registered set does not name. Read in one request, that set named the first
thousand assets, so every asset past it (and its filmstrip and proxy) was
garbage by construction."""
import datetime as dt
import json
import re

import media
import sb
from handlers import post

CAP = 1000


def _fake_rest(rows):
    def get(path):
        if not path.startswith("assets"):
            return []
        lim = re.search(r"[?&]limit=(\d+)", path)
        off = re.search(r"[?&]offset=(\d+)", path)
        start = int(off.group(1)) if off else 0
        n = min(CAP, int(lim.group(1)) if lim else CAP)
        return rows[start:start + n]
    return get


def test_the_registered_set_is_every_row_and_every_sidecar(monkeypatch):
    n = 2500
    rows = [{"id": f"{i:05d}", "b2_key": f"library/{i}.mp4",
             "strip": f"filmstrips/{i}.jpg" if i % 2 else None,
             "proxy": f"proxies/{i}.mp4" if i % 5 == 0 else None} for i in range(n)]
    live = [r["b2_key"] for r in rows] + [r["strip"] for r in rows if r["strip"]] \
        + [r["proxy"] for r in rows if r["proxy"]] + ["library/true-orphan.mp4"]
    old = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=30)
    monkeypatch.setattr(media, "b2_list", lambda: [(k, 10, old) for k in live])
    monkeypatch.setattr(sb, "get", _fake_rest(rows))
    manifest = {}

    def put(local, key, content_type=None, ai=None):
        with open(local) as f:
            manifest.update(json.load(f))

    monkeypatch.setattr(media, "b2_put", put)
    monkeypatch.setattr(sb, "job_patch", lambda *a, **k: None)
    monkeypatch.setattr(sb, "job_done", lambda *a, **k: None)
    post.handle_gc_sweep({"id": "g1", "payload": {"phase": "scan"}})
    assert [k["key"] for k in manifest["keys"]] == ["library/true-orphan.mp4"]


def test_paging_stops_on_an_empty_page_not_a_short_one(monkeypatch):
    # A smaller cap than asked for returns short pages; stopping at the first
    # one would be the same truncation with a different number.
    rows = [{"id": str(i)} for i in range(1234)]

    def get(path):
        off = int(re.search(r"offset=(\d+)", path).group(1))
        return rows[off:off + 300]

    monkeypatch.setattr(sb, "get", get)
    assert len(post._every_row("assets?select=id")) == 1234
