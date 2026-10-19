"""Reference modules (COSTU-25): the guided flow's server half.

What must hold, each silent when wrong:
  * a job row is not proof the browser validated its sources — a sheet grid, a
    binned asset, another project's picture or a tiny still is refused BEFORE
    any GPU time is spent;
  * the autogrow inputs are namespaced (`refs_image.ref_image_N`) and survive
    fitting to the installed node — a bare key is dropped by ComfyUI and the
    module is built from nothing;
  * the module is recorded on the entry only after the file exists, and the
    write re-reads the doc so a concurrent edit to another key survives;
  * a render re-stages a missing cache file from B2, and a module whose asset
    was deleted fails the render by NAME rather than rendering without it.
"""
import json
import os
import re
import struct

import pytest

import refmods as RM
from handlers import refmods as H


def _asset(aid, **kw):
    return {"id": aid, "kind": "image", "b2_key": f"refs/{aid}.png", "project_id": "p1",
            "width": 1024, "height": 1024, "deleted_at": None, **kw}


def test_a_1024_square_costs_1024_tokens_in_full_mode():
    # the pack's own worked example: 1024x1024 -> 64x64 latent -> 32x32 patches
    assert RM.tokens_for(1024, 1024) == 1024
    # never upscaled: a 512 still stays 512 -> 32x32 latent -> 256 tokens
    assert RM.tokens_for(512, 512) == 256
    # a portrait sheet keeps its aspect and floors to /32
    assert RM.encode_dims(768, 1344) == (768, 1344)
    assert RM.encode_dims(1500, 3000) == (1024, 2048)
    # compressed pools to a small grid whatever the size
    assert RM.tokens_for(1024, 1024, mode="compressed", pool=16) == 64


def test_validation_refuses_what_would_waste_or_mislead_a_render():
    ok = RM.validate_sources([_asset("a"), _asset("b")], project_id="p1")
    assert ok["ok"] and ok["tokens"] == 2048
    bad = RM.validate_sources(
        [_asset("a"), _asset("a"), _asset("v", kind="video"), _asset("d", deleted_at="x"),
         _asset("o", project_id="p2"), _asset("s", width=200, height=900),
         _asset("t")], project_id="p1", roles={"t": "turnaround"})
    text = " | ".join(bad["problems"])
    assert not bad["ok"]
    for needle in ("listed twice", "not a picture", "in the bin", "another project",
                   "under 256px", "turnaround sheet"):
        assert needle in text, needle
    # a sheet is allowed only on request
    assert RM.validate_sources([_asset("t")], project_id="p1", roles={"t": "turnaround"},
                               allow_sheets=True)["ok"]
    # the token budget is a problem, not a warning
    many = [_asset(f"x{i}", width=2048, height=2048) for i in range(6)]
    over = RM.validate_sources(many, project_id="p1", ref_resolution=2048)
    assert not over["ok"] and "budget" in over["problems"][-1]
    # compressed identity is allowed but WARNED
    w = RM.validate_sources([_asset("a")], project_id="p1", mode="compressed")
    assert w["ok"] and any("lose faces" in x for x in w["warnings"])
    assert not RM.validate_sources([], project_id="p1")["ok"]


def test_default_sources_lead_with_the_face_and_skip_sheets_and_archives():
    rows = [{"role": "turnaround", "asset_id": "t", "slot": 0},
            {"role": "full_body", "asset_id": "b", "slot": 0},
            {"role": "face", "asset_id": "f_old", "slot": 91},
            {"role": "face", "asset_id": "f", "slot": 0},
            {"role": "side", "asset_id": "b", "slot": 0}]
    assert [r["asset_id"] for r in RM.default_sources("character", rows)] == ["f", "b"]


def test_the_graph_keeps_its_namespaced_refs_through_fitting():
    spec = {"input": {"required": {"name": ["STRING", {}], "mode": [["encode", "training"], {}],
                                   "concept_type": [["identity"], {}]},
                      "optional": {"vae": ["VAE", {}], "ref_resolution": ["INT", {}],
                                   "save": ["BOOLEAN", {}], "subfolder": ["STRING", {}]}}}
    g = RM.extract_graph(["a.png", "b.png"], name="Mira Vale", project_id="p1abcdefg",
                         vae="vae.safetensors", extract_spec=spec)
    ex = g["2"]["inputs"]
    assert ex["refs_image.ref_image_1"] == ["11", 0]
    assert ex["refs_image.ref_image_2"] == ["12", 0]
    assert "ref_image_1" not in ex
    assert ex["name"] == "mira-vale" and ex["mode"] == "encode"
    assert ex["subfolder"] == "qamba/p1abcdef"
    assert "pool_h" not in ex          # undeclared by this spec -> dropped
    assert g["4"]["inputs"]["images"] == ["3", 1]     # the DECODED stored latent
    assert g["3"]["inputs"]["visual_preview"] == "full_video"
    assert RM.extract_graph(["a.png"], name="x", project_id="p", vae="v",
                            preview=False).keys() == {"1", "11", "2"}
    with pytest.raises(ValueError):
        RM.extract_graph([], name="x", project_id="p", vae="v")


def _write_mod(path, shape=(1, 24, 2, 64, 48), kind="video"):
    meta = {"refmod_meta": json.dumps({"kind": kind, "concept_type": "identity", "version": 2})}
    head = json.dumps({"__metadata__": meta,
                       "latent": {"dtype": "F16", "shape": list(shape), "data_offsets": [0, 0]}})
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(struct.pack("<Q", len(head)) + head.encode())


def test_header_summary_reads_tokens_without_loading_tensors(tmp_path):
    p = str(tmp_path / "m.safetensors")
    _write_mod(p)
    info = RM.summarize_header(RM.read_header(p))
    assert info["kind"] == "video" and info["frames"] == 2
    assert info["tokens"] == 2 * 32 * 24
    with open(p, "wb") as f:
        f.write(struct.pack("<Q", 10 ** 9))
    with pytest.raises(ValueError):
        RM.read_header(p)


def test_merge_keeps_other_doc_keys_and_replaces_by_name():
    doc = {"identity_line": "x", "refmods": [{"name": "a", "v": 1}, {"name": "b"}]}
    out = RM.merge_module(doc, {"name": "a", "v": 2})
    assert out["identity_line"] == "x"
    assert [m["name"] for m in out["refmods"]] == ["b", "a"] and out["refmods"][1]["v"] == 2
    assert RM.remove_module(out, "a")["refmods"] == [{"name": "b"}]
    assert RM.active_modules({"refmods": [{"name": "a", "active": True, "b2_key": "k"},
                                          {"name": "b", "active": False, "b2_key": "k"}]}) \
        == [{"name": "a", "active": True, "b2_key": "k"}]


def test_compatibility_names_what_cannot_take_a_module():
    assert RM.compatibility("minimax-h3-pdd", "r2v") == []
    assert RM.compatibility("minimax-h3", "i2v") == []
    assert RM.compatibility("ltx-25", "r2v")
    assert RM.compatibility("minimax-h3", "t2v")
    assert RM.compatibility("minimax-h3", "r2v", refine={"scale": 1.25})


class FakeSB:
    def __init__(self, t):
        self.t, self.patches = t, []

    def get(self, path):
        table = path.split("?")[0]
        rows = self.t.get(table, [])
        for m in re.finditer(r"([a-z_]+)=(eq|in)\.\(?([^&)]*)\)?", path):
            col, op, val = m.groups()
            if col in ("select", "order", "limit"):
                continue
            vals = val.split(",") if op == "in" else [val]
            rows = [r for r in rows if str(r.get(col)) in vals]
        return [dict(r) for r in rows]

    def asset_by_id(self, aid):
        r = [a for a in self.t.get("assets", []) if a["id"] == aid]
        return r[0] if r else None

    def patch(self, path, body, want_rows=False):
        self.patches.append((path, body))


def test_a_missing_cache_file_is_restaged_and_a_deleted_asset_fails_by_name(tmp_path, monkeypatch):
    monkeypatch.setattr(H.R, "COMFY_ROOT", str(tmp_path))
    fake = FakeSB({"assets": [{"id": "A", "b2_key": "refmods/p1/mira.safetensors"}]})
    monkeypatch.setattr(H, "sb", fake)
    fetched = []

    def b2_get(key, dest):
        fetched.append(key)
        _write_mod(dest)
    monkeypatch.setattr(H.media, "b2_get", b2_get)
    mod = {"name": "qamba/p1/mira", "asset_id": "A", "b2_key": "old", "label": "Mira"}
    assert H.ensure_file(mod) == "qamba/p1/mira"
    assert fetched == ["refmods/p1/mira.safetensors"]
    assert os.path.exists(tmp_path / "models/refmods/qamba/p1/mira.safetensors")
    H.ensure_file(mod)                      # cached now: no second fetch
    assert len(fetched) == 1
    gone = {"name": "qamba/p1/kai", "asset_id": "Z", "label": "Kai"}
    with pytest.raises(ValueError, match="'Kai' was deleted"):
        H.ensure_file(gone)
    with pytest.raises(ValueError, match="leaves models/refmods"):
        H.local_file("../../etc/passwd")


def test_block_modules_reads_active_modules_and_matches_old_plans_by_name(monkeypatch):
    doc_on = {"refmods": [{"name": "qamba/p1/mira", "active": True, "b2_key": "k"}]}
    fake = FakeSB({"bible_entries": [
        {"id": "e1", "project_id": "p1", "kind": "character", "name": "Mira Vale", "doc": doc_on},
        {"id": "e2", "project_id": "p1", "kind": "character", "name": "Kai", "doc": {}}]})
    monkeypatch.setattr(H, "sb", fake)
    assert [m["name"] for m in H.block_modules([{"entry_id": "e1"}, {"entry_id": "e2"}])] \
        == ["qamba/p1/mira"]
    # a plan written before entry_id existed: matched by base name
    old = [{"purpose": "character", "label": "Mira Vale"}]
    assert H.block_modules(old, project_id="p1")[0]["entry"] == "Mira Vale"
    assert H.block_modules([{"entry_id": "e1"}], {"refmods": False}) == []
