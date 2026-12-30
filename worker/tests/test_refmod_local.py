"""Reference modules for a project on this computer.

Its rows are a file and its media a folder, so what is checked here is the
FOLDER: what a build leaves in it, what a stopped one does not, and that a
render reads it and never asks the studio's bucket. The last tests hold the
cloud's build to what it was.
"""
import contextlib
import io
import json
import os
import shutil
import struct
import sys
import zlib

import pytest

import plan_cli
import sb as real_sb
from handlers import images as I
from handlers import orbit
from handlers import post
from handlers import refmods as H
from test_refmod_create import FakeSB, _asset, _write_mod

VAE = "minimax_h3_video_vae_fp16.safetensors"
# As the app queues it: `preview` is never named, so every build draws one.
JOB = {"id": "aaaaaaaa-1", "kind": "refmod_create",
       "payload": {"entry_id": "e1", "asset_ids": ["f"], "name": "Mira", "activate": True}}
KEY = "refmods/p1/mira_aaaaaaaa.safetensors"
PREVIEW = "refmods/p1/mira_aaaaaaaa_preview.png"


class StudioSB(FakeSB):
    """FakeSB plus the writes a build makes."""
    def __init__(self, t):
        super().__init__(t)
        self.cancel, self.done, self.deleted = False, [], []

    def assets_by_ids(self, ids):
        return {a["id"]: a for a in self.t["assets"] if a["id"] in ids}

    def register_asset(self, key, kind, **kw):
        row = {"id": f"new{len(self.t['assets'])}", "b2_key": key, "deleted_at": None}
        self.t["assets"].append(row)
        return row

    def patch(self, path, body, want_rows=False):
        table, _, rid = path.partition("?id=eq.")
        for r in self.t[table]:
            if r["id"] == rid:
                r.update(body)

    def delete(self, path):
        self.deleted.append(path)
        key = path.split("b2_key=eq.")[1]
        self.t["assets"] = [a for a in self.t["assets"] if a["b2_key"] != key]

    def job_progress(self, *a, **kw):
        pass

    def job_done(self, jid, **kw):
        self.done.append(jid)

    def cancel_requested(self, jid):
        return self.cancel


class Studio:
    """One entry with one sheet, and an engine that writes a module the way the
    pack's Extract node does."""
    def __init__(self, tmp_path, monkeypatch, local=True):
        self.engine, self.project = tmp_path / "engine", tmp_path / "project"
        self.cache = self.engine / "models/refmods/qamba/p1/mira.safetensors"
        os.makedirs(self.engine / "input")
        os.makedirs(self.project / "refs")
        (self.project / "refs/f.png").write_bytes(b"picture")
        self.sb = StudioSB({
            "assets": [_asset("f")],
            "bible_assets": [{"entry_id": "e1", "asset_id": "f", "role": "face", "slot": 0}],
            "bible_entries": [{"id": "e1", "project_id": "p1", "kind": "character",
                               "name": "Mira Vale", "doc": {"identity_line": "x"}}]})
        self.frames, self.submitted, self.bucket = 2, 0, []

        def submit(graph):
            self.submitted += 1
            _write_mod(str(self.cache), shape=(1, 24, self.frames, 64, 48))
            return "prompt"

        def bucket(key, dest, tries=3):
            self.bucket.append(key)
            raise RuntimeError("the bucket was asked")
        monkeypatch.setattr(H, "sb", self.sb)
        monkeypatch.setattr(H.R, "COMFY_ROOT", str(self.engine))
        monkeypatch.setenv("COMFY_ROOT", str(self.engine))
        monkeypatch.setattr(H.R, "load_map", lambda: {H.R.TIER: {"models": {}}})
        monkeypatch.setattr(H.staging, "sweep_job", lambda jid: None)
        monkeypatch.setattr(I, "_has_node", lambda n: True)
        monkeypatch.setattr(I, "_node_spec", lambda n: None)
        monkeypatch.setattr(post, "_combo_values", lambda node, field: (VAE,))
        monkeypatch.setattr(H.comfy, "submit", submit)
        monkeypatch.setattr(H.comfy, "wait", lambda pid, **kw: {})
        monkeypatch.setattr(H.media, "_http_get", bucket, raising=False)
        monkeypatch.setenv("QAMBA_MEDIA_ROOT", str(self.project) if local else "")

    def files(self):
        return sorted(os.path.relpath(os.path.join(d, f), self.project).replace(os.sep, "/")
                      for d, _s, fs in os.walk(self.project) for f in fs)

    def doc(self):
        return self.sb.t["bible_entries"][0]["doc"]

    def render(self):
        """What a block render does with the entry's modules, up to the graph."""
        return H.resolve_arg(H.block_modules([{"entry_id": "e1"}]), lambda n: None)


def _interrupted(pid, **kw):
    raise H.comfy.Canceled("stopped")


def test_a_module_is_built_into_the_projects_folder_and_a_render_uses_it(tmp_path, monkeypatch):
    assert "refmod_create" in plan_cli.RENDER_KINDS
    build, refusal = plan_cli._dispatch(JOB)
    assert refusal is None
    s = Studio(tmp_path, monkeypatch)
    build(JOB)
    assert s.files() == [KEY, "refs/f.png"]
    assert s.cache.exists(), "the engine has its copy"
    assert s.doc()["identity_line"] == "x" and s.doc()["refmods"][0]["b2_key"] == KEY
    assert s.sb.done and not s.sb.deleted

    # an engine that was reinstalled holds nothing: staged from the project
    want = (s.project / KEY).read_bytes()
    os.remove(s.cache)
    assert [m["file"] for m in s.render()["mods"]] == ["qamba/p1/mira"]
    assert s.cache.read_bytes() == want
    # another build's file under the same name is replaced, not used
    _write_mod(str(s.cache), shape=(1, 24, 9, 64, 48))
    s.render()
    assert s.cache.read_bytes() == want
    assert s.bucket == []


def _png(path, w, h):
    """A grey PNG written by hand: the Python these tests stand for has no Pillow."""
    def chunk(tag, body):
        return (struct.pack(">I", len(body)) + tag + body
                + struct.pack(">I", zlib.crc32(tag + body)))
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n"
                + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress((b"\0" + b"\x80" * w * 3) * h))
                + chunk(b"IEND", b""))
    return path


def _without_pillow(monkeypatch, sizes):
    """The Python "Utilities only" installs, and an engine that decoded `sizes`."""
    monkeypatch.setitem(sys.modules, "PIL", None)
    monkeypatch.setattr(orbit, "_fetch_all", lambda outs, nid, dest, stem: [
        _png(os.path.join(dest, f"{stem}_{i}.png"), w, h) for i, (w, h) in enumerate(sizes)])


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
@pytest.mark.parametrize("sizes, width", [
    ([(512, 512)], 256),
    ([(512, 512), (256, 512), (512, 256)], 256 + 4 + 128 + 4 + 512)])
def test_a_python_without_pillow_draws_the_whole_preview(tmp_path, monkeypatch, sizes, width):
    s = Studio(tmp_path, monkeypatch)
    _without_pillow(monkeypatch, sizes)
    H.handle_refmod_create(JOB)
    assert s.files() == [KEY, PREVIEW, "refs/f.png"] and s.sb.done and s.cache.exists()
    assert s.doc()["refmods"][0]["preview_key"] == PREVIEW
    png = (s.project / PREVIEW).read_bytes()
    assert png[:4] == b"\x89PNG" and struct.unpack(">II", png[16:24]) == (width, 256)


def test_a_module_is_kept_when_nothing_here_can_draw_its_preview(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    _without_pillow(monkeypatch, [(64, 64)])
    monkeypatch.setattr(H.shutil, "which", lambda name: None)
    H.handle_refmod_create(JOB)
    assert s.files() == [KEY, "refs/f.png"] and s.sb.done and s.cache.exists()
    assert s.doc()["refmods"][0]["preview_key"] is None


@pytest.mark.parametrize("when", ["encoding", "at the end", "the row fails"])
def test_a_stopped_build_leaves_no_half_module_behind(tmp_path, monkeypatch, when):
    s = Studio(tmp_path, monkeypatch)
    if when == "encoding":
        monkeypatch.setattr(H.comfy, "wait", _interrupted)
    elif when == "at the end":
        s.sb.cancel = True
    else:
        def patch(path, body, want_rows=False):
            raise RuntimeError("the row could not be written")
        monkeypatch.setattr(s.sb, "patch", patch)
    with pytest.raises(RuntimeError):
        H.handle_refmod_create(JOB)
    assert s.submitted == 1, "it stopped after the engine had written the file"
    assert s.files() == ["refs/f.png"] and not s.cache.exists()
    assert [a["id"] for a in s.sb.t["assets"]] == ["f"]
    assert s.doc() == {"identity_line": "x"} and not s.sb.done


def test_a_stopped_rebuild_keeps_the_module_it_was_to_replace(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    H.handle_refmod_create(JOB)
    good = s.cache.read_bytes()
    s.frames, s.sb.cancel = 5, True
    with pytest.raises(H.comfy.Canceled):
        H.handle_refmod_create({**JOB, "id": "bbbbbbbb-2"})
    assert s.files() == [KEY, "refs/f.png"]
    s.render()
    assert s.cache.read_bytes() == good


def test_a_missing_file_is_named_with_the_way_to_build_it_again(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    H.handle_refmod_create(JOB)
    path = s.project / KEY
    say = "'Mira' is missing or damaged.*mira_aaaaaaaa.*open Mira Vale in the bible and press Rebuild"
    path.write_bytes(path.read_bytes() + b"more")
    with pytest.raises(ValueError, match=say):
        s.render()
    os.remove(path)
    assert s.cache.exists(), "the engine's copy does not stand in for it"
    with pytest.raises(ValueError, match=say):
        s.render()
    s.sb.t["assets"][-1]["deleted_at"] = "2026-12-29"
    with pytest.raises(ValueError, match="'Mira' was deleted.*press Rebuild"):
        s.render()
    assert s.bucket == []


def test_what_the_computer_lacks_is_named_before_the_engine_is_asked(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch)
    monkeypatch.setattr(post, "_combo_values", lambda node, field: ("other.safetensors",))
    with pytest.raises(ValueError, match="video VAE.*download MiniMax H3 in the engine window"):
        H.handle_refmod_create(JOB)
    monkeypatch.setattr(I, "_has_node", lambda n: False)
    with pytest.raises(ValueError, match="update the engine in the engine window"):
        H.handle_refmod_create(JOB)
    assert s.submitted == 0


def test_a_cloud_build_is_as_before(tmp_path, monkeypatch):
    s = Studio(tmp_path, monkeypatch, local=False)
    puts = []
    monkeypatch.setattr(H.media, "b2_get", lambda key, dest: None)
    monkeypatch.setattr(H.media, "b2_put", lambda src, key, content_type=None: puts.append(key))
    # neither the question about the VAE nor the second look at a cancel is the cloud's
    monkeypatch.setattr(post, "_combo_values", lambda node, field: ("other.safetensors",))
    s.sb.cancel = True
    H.handle_refmod_create(JOB)
    assert puts == [KEY] and s.sb.done and s.doc()["refmods"][0]["b2_key"] == KEY
    # a stopped one takes nothing back
    monkeypatch.setattr(H.comfy, "wait", _interrupted)
    with pytest.raises(H.comfy.Canceled):
        H.handle_refmod_create({**JOB, "id": "bbbbbbbb-2"})
    assert s.sb.deleted == [] and s.cache.exists()
    # and a missing pack is still the pod's own sentence
    monkeypatch.setattr(I, "_has_node", lambda n: False)
    with pytest.raises(ValueError, match="infra/install_custom_nodes.sh"):
        H.handle_refmod_create(JOB)


def test_a_stopped_desktop_job_is_recorded_as_stopped_and_not_as_failed(tmp_path, monkeypatch):
    said, path = [], tmp_path / "job.json"
    path.write_text(json.dumps(JOB))
    monkeypatch.setattr(plan_cli, "preflight", lambda kind, **more: None)
    monkeypatch.setattr(plan_cli, "_dispatch", lambda job: (_interrupted, None))
    monkeypatch.setattr(real_sb, "cancel_requested", lambda jid: False)
    monkeypatch.setattr(real_sb, "job_canceled", lambda jid, note="": said.append("canceled"))
    monkeypatch.setattr(real_sb, "job_patch", lambda jid, body: said.append(body))
    monkeypatch.setattr(real_sb, "fail_dependents", lambda jid: said.append("dependents"))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        plan_cli.main(["plan_cli.py", str(path)])
    assert said == ["canceled", "dependents"]
    # the exact word `localWorker` closes a job as canceled on
    assert json.loads(out.getvalue().splitlines()[-1]) == {"ok": False, "error": "canceled"}
