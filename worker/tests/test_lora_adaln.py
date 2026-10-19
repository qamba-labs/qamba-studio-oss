"""lora_adaln: rewriting an H3 adapter's AdaLN modules for the other layout.

Everything here is synthetic — no checkpoint, no network — and the files are
written by a tiny safetensors writer of the test's own, so the module's
streaming writer is checked by reading its output back rather than by itself.
The central claim is EXACTNESS: on the basis's curve points the converted
adapter's AdaLN delta, computed the way ComfyUI applies it (alpha/rank scale
on `up @ down`, `diff_b` added to the bias as-is), equals the original's.
"""
import json
import os
import struct
import sys

import pytest

np = pytest.importorskip("numpy")

import lora_adaln as LA  # noqa: E402

W, FULL, ROWS = 8, LA.FULL_WIDTH, 1025


# ── fixtures of the test's own making ─────────────────────────────────────

def write_st(path, tensors, meta=None):
    header, blobs, off = {}, [], 0
    for k, (dt, a) in tensors.items():
        a = np.asarray(a)
        if dt == "F32":
            b = a.astype("<f4").tobytes()
        elif dt == "F64":
            b = a.astype("<f8").tobytes()
        elif dt == "F16":
            b = a.astype("<f2").tobytes()
        elif dt == "BF16":   # truncation: the reader must give back exactly these
            b = (a.astype(np.float32).view(np.uint32) >> 16).astype("<u2").tobytes()
        else:
            raise ValueError(dt)
        header[k] = {"dtype": dt, "shape": list(a.shape), "data_offsets": [off, off + len(b)]}
        blobs.append(b)
        off += len(b)
    if meta:
        header["__metadata__"] = meta
    h = json.dumps(header).encode()
    with open(path, "wb") as f:
        f.write(struct.pack("<Q", len(h)))
        f.write(h)
        f.write(b"".join(blobs))
    return str(path)


def make_bases(d, seed=0):
    """Two trunks whose tables are EXACTLY affinely related (tau_fl = H tau_ref
    + h), each with an orthonormal V and its own offset c — the real bases'
    structure (their V has singular values within 0.2% of 1)."""
    rng = np.random.default_rng(seed)
    t = np.linspace(0, 1, ROWS)
    tau_ref = np.stack([np.cos((k + 1) * np.pi * t) + 0.1 * k for k in range(W)], axis=1)
    H = np.eye(W) + 0.1 * rng.standard_normal((W, W))
    h = 0.05 * rng.standard_normal(W)
    tau_fl = tau_ref @ H.T + h
    os.makedirs(d, exist_ok=True)
    for trunk, tau in (("fl2va", tau_fl), ("ref2va", tau_ref)):
        V, _ = np.linalg.qr(rng.standard_normal((FULL, W)))
        c = 0.3 * rng.standard_normal(FULL)
        write_st(os.path.join(d, f"basis_{trunk}.safetensors"),
                 {"c": ("F32", c), "V": ("F32", V), LA.TABLE_KEY: ("F32", tau)},
                 {"trunk": trunk, "residual": "1.0e-05"})
    return d


def adaln_prefix(i, naming):
    return (f"diffusion_model.blocks.{i}.adaln_proj.linear" if naming == "diffusers"
            else f"lora_unet_blocks_{i}_adaln_proj_linear")


def make_lora(path, *, width, rank=4, out=96, naming="diffusers", alpha=None,
              blocks=2, dtype="F32", diff_b=False, meta=None, extra=None, seed=1):
    rng = np.random.default_rng(seed)
    up_s, down_s = ((".lora_B.weight", ".lora_A.weight") if naming == "diffusers"
                    else (".lora_up.weight", ".lora_down.weight"))
    ts = {}
    for i in range(blocks):
        pre = adaln_prefix(i, naming)
        ts[pre + down_s] = (dtype, 0.1 * rng.standard_normal((rank, width)))
        ts[pre + up_s] = (dtype, 0.1 * rng.standard_normal((out, rank)))
        if alpha is not None:
            ts[pre + ".alpha"] = ("F32", np.array(alpha, dtype=np.float32))
        if diff_b:
            ts[pre + ".diff_b"] = ("F32", rng.standard_normal(out))
        # an attention module that must come through byte-identical
        ts[f"diffusion_model.blocks.{i}.attn.qkv_proj.lora_A.weight"] = (dtype, rng.standard_normal((rank, 32)))
        ts[f"diffusion_model.blocks.{i}.attn.qkv_proj.lora_B.weight"] = (dtype, rng.standard_normal((48, rank)))
    ts.update(extra or {})
    return write_st(path, ts, meta)


def comfy_delta(path, i, naming, coords):
    """The module's AdaLN output delta over `coords` rows, as ComfyUI applies
    it: (alpha/rank) * up @ down @ x, plus `diff_b`."""
    n, hdr, _ = LA.read_header(path)
    pre = adaln_prefix(i, naming)
    up_s, down_s = ((".lora_B.weight", ".lora_A.weight") if naming == "diffusers"
                    else (".lora_up.weight", ".lora_down.weight"))
    A = LA.read_tensor(path, n, hdr[pre + down_s])
    B = LA.read_tensor(path, n, hdr[pre + up_s])
    scale = 1.0
    if pre + ".alpha" in hdr:
        scale = float(LA.read_tensor(path, n, hdr[pre + ".alpha"]).reshape(-1)[0]) / A.shape[0]
    d = scale * (coords @ A.T) @ B.T
    if pre + ".diff_b" in hdr:
        d = d + LA.read_tensor(path, n, hdr[pre + ".diff_b"]).reshape(-1)
    return d


def rel(a, b):
    return float(np.linalg.norm(a - b) / np.linalg.norm(b))


@pytest.fixture
def bases(tmp_path):
    d = make_bases(str(tmp_path / "basis"))
    return d, {t: LA.load_basis(os.path.join(d, f"basis_{t}.safetensors"), t) for t in LA.TRUNKS}


# ── the math ──────────────────────────────────────────────────────────────

@pytest.mark.parametrize("dtype,tol", [("F64", 1e-11), ("F32", 1e-5)])
def test_table_to_full_is_exact_on_the_curve_points(tmp_path, bases, dtype, tol):
    d, B = bases
    src = make_lora(tmp_path / "x.safetensors", width=W)
    dst = str(tmp_path / "x.adaln-full-fl2va.safetensors")
    rep = LA.convert_file(src, dst, target_layout="full", dst_trunk="fl2va", src_trunk="fl2va",
                          basis_dir=d, out_dtype=dtype, log=lambda *_: None)
    tau, e = B["fl2va"].table, B["fl2va"].fitted_embedding()
    for i in range(2):
        assert rel(comfy_delta(dst, i, "diffusers", e), comfy_delta(src, i, "diffusers", tau)) < tol
    assert rep["from"] == "table-fl2va" and rep["to"] == "full-fl2va"
    assert rep["rel_error_math"] < 1e-11 and rep["modules"] == 2


def test_full_to_table_is_exact_on_the_curve_points(tmp_path, bases):
    d, B = bases
    src = make_lora(tmp_path / "y.safetensors", width=FULL)
    dst = str(tmp_path / "y.adaln-table-ref2va.safetensors")
    LA.convert_file(src, dst, target_layout="table", dst_trunk="ref2va",
                    basis_dir=d, out_dtype="F64", log=lambda *_: None)
    tau, e = B["ref2va"].table, B["ref2va"].fitted_embedding()
    for i in range(2):
        assert rel(comfy_delta(dst, i, "diffusers", tau), comfy_delta(src, i, "diffusers", e)) < 1e-11
    _, hdr, _ = LA.read_header(dst)
    assert hdr["diffusion_model.blocks.0.adaln_proj.linear.lora_A.weight"]["shape"] == [4, W]


def test_across_trunks_the_delta_is_kept_as_a_function_of_the_timestep(tmp_path, bases):
    """A table adapter trained on fl2va, converted for the FULL ref2va
    checkpoint: what must survive is its delta at each timestep, which it
    reads off the fl2va table and the target reads off ref2va's embedding."""
    d, B = bases
    src = make_lora(tmp_path / "z.safetensors", width=W)
    dst = str(tmp_path / "z.adaln-full-ref2va.safetensors")
    rep = LA.convert_file(src, dst, target_layout="full", dst_trunk="ref2va", src_trunk="fl2va",
                          basis_dir=d, out_dtype="F64", log=lambda *_: None)
    got = comfy_delta(dst, 0, "diffusers", B["ref2va"].fitted_embedding())
    want = comfy_delta(src, 0, "diffusers", B["fl2va"].table)
    assert rel(got, want) < 1e-5            # the tables were stored as F32
    assert rep["table_alignment_residual"] < 1e-5


def test_kohya_alpha_scales_the_bias_like_comfy_scales_the_pair(tmp_path, bases):
    """ComfyUI multiplies up@down by alpha/rank but adds diff_b as it is — so
    the constant the conversion leaves behind must carry that factor itself."""
    d, B = bases
    src = make_lora(tmp_path / "k.safetensors", width=W, naming="kohya", alpha=2.0, rank=8)
    dst = str(tmp_path / "k.full.safetensors")
    LA.convert_file(src, dst, target_layout="full", dst_trunk="fl2va", src_trunk="fl2va",
                    basis_dir=d, out_dtype="F64", log=lambda *_: None)
    tau, e = B["fl2va"].table, B["fl2va"].fitted_embedding()
    assert rel(comfy_delta(dst, 1, "kohya", e), comfy_delta(src, 1, "kohya", tau)) < 1e-11
    _, hdr, _ = LA.read_header(dst)
    assert hdr["lora_unet_blocks_1_adaln_proj_linear.alpha"]["shape"] == []   # kept, rank unchanged


def test_an_existing_diff_b_is_added_to_not_replaced(tmp_path, bases):
    d, B = bases
    src = make_lora(tmp_path / "b.safetensors", width=W, diff_b=True)
    dst = str(tmp_path / "b.full.safetensors")
    LA.convert_file(src, dst, target_layout="full", dst_trunk="fl2va", src_trunk="fl2va",
                    basis_dir=d, out_dtype="F64", log=lambda *_: None)
    tau, e = B["fl2va"].table, B["fl2va"].fitted_embedding()
    assert rel(comfy_delta(dst, 0, "diffusers", e), comfy_delta(src, 0, "diffusers", tau)) < 1e-11


def test_untouched_tensors_and_metadata_come_through(tmp_path, bases):
    d, _ = bases
    src = make_lora(tmp_path / "u.safetensors", width=W, dtype="BF16", meta={"ss_base_model_version": "h3"})
    dst = str(tmp_path / "u.full.safetensors")
    LA.convert_file(src, dst, target_layout="full", dst_trunk="fl2va", basis_dir=d,
                    log=lambda *_: None)
    n1, h1, m1 = LA.read_header(src)
    n2, h2, m2 = LA.read_header(dst)
    key = "diffusion_model.blocks.1.attn.qkv_proj.lora_B.weight"
    with open(src, "rb") as a, open(dst, "rb") as b:
        s1, e1 = h1[key]["data_offsets"]
        s2, e2 = h2[key]["data_offsets"]
        a.seek(8 + n1 + s1)
        b.seek(8 + n2 + s2)
        assert a.read(e1 - s1) == b.read(e2 - s2)
    assert h2[key]["dtype"] == "BF16"
    # the converted halves are F32 by default — see the module on cancellation
    assert h2["diffusion_model.blocks.0.adaln_proj.linear.lora_A.weight"]["dtype"] == "F32"
    assert h2["diffusion_model.blocks.0.adaln_proj.linear.diff_b"]["shape"] == [96]
    assert m2["ss_base_model_version"] == "h3"
    report = json.loads(m2["qamba_adaln"])
    assert report["source_trunk_reason"].startswith("no single trunk")
    assert (8 + n2) % 8 == 0                    # header padded like every writer
    assert not [f for f in os.listdir(tmp_path) if f.endswith(".part")]


def test_bf16_storage_is_refused_at_the_default_gate_and_allowed_when_asked(tmp_path, bases):
    """bf16 rounding is amplified by the cancellation between A@L and the
    bias term; the gate measures the STORED file, so asking for bf16 at 1e-3
    must refuse rather than write something worse than it says."""
    d, _ = bases
    src = make_lora(tmp_path / "q.safetensors", width=W, rank=16, out=512)
    dst = str(tmp_path / "q.full.safetensors")
    with pytest.raises(LA.AdalnError, match="as stored"):
        LA.convert_file(src, dst, target_layout="full", dst_trunk="fl2va", src_trunk="fl2va",
                        basis_dir=d, out_dtype="BF16", max_rel_error=1e-5, log=lambda *_: None)
    assert not os.path.exists(dst)
    LA.convert_file(src, dst, target_layout="full", dst_trunk="fl2va", src_trunk="fl2va",
                    basis_dir=d, out_dtype="BF16", max_rel_error=5e-2, log=lambda *_: None)
    assert os.path.exists(dst)


def test_a_basis_that_does_not_describe_the_tables_is_refused(tmp_path):
    """Two unrelated tables cannot be aligned; the gate must catch it and
    nothing may be written."""
    d = make_bases(str(tmp_path / "b"))
    rng = np.random.default_rng(7)
    V, _ = np.linalg.qr(rng.standard_normal((FULL, W)))
    write_st(os.path.join(d, "basis_ref2va.safetensors"),
             {"c": ("F32", rng.standard_normal(FULL)), "V": ("F32", V),
              LA.TABLE_KEY: ("F32", rng.standard_normal((ROWS, W)))}, {"trunk": "ref2va"})
    src = make_lora(tmp_path / "x.safetensors", width=W)
    dst = str(tmp_path / "x.out.safetensors")
    with pytest.raises(LA.AdalnError, match="gate"):
        LA.convert_file(src, dst, target_layout="full", dst_trunk="ref2va", src_trunk="fl2va",
                        basis_dir=d, log=lambda *_: None)
    assert not os.path.exists(dst)


@pytest.mark.parametrize("extra,match", [
    ({"diffusion_model.blocks.0.adaln_proj.linear.dora_scale": ("F32", np.ones((96, 1)))}, "low-rank"),
    ({"diffusion_model.blocks.9.adaln_proj.linear.lokr_w1": ("F32", np.ones((8, 8)))}, "low-rank"),
])
def test_formats_that_are_not_a_low_rank_pair_are_refused(tmp_path, bases, extra, match):
    d, _ = bases
    src = make_lora(tmp_path / "x.safetensors", width=W, extra=extra)
    with pytest.raises(LA.AdalnError, match=match):
        LA.convert_file(src, str(tmp_path / "o.safetensors"), target_layout="full",
                        dst_trunk="fl2va", basis_dir=d, log=lambda *_: None)


def test_refusals_that_name_what_is_wrong(tmp_path, bases):
    d, _ = bases
    none = write_st(tmp_path / "n.safetensors",
                    {"diffusion_model.blocks.0.attn.qkv_proj.lora_A.weight": ("F32", np.ones((4, 32))),
                     "diffusion_model.blocks.0.attn.qkv_proj.lora_B.weight": ("F32", np.ones((48, 4)))})
    with pytest.raises(LA.AdalnError, match="applies whole"):
        LA.convert_file(none, str(tmp_path / "o1.safetensors"), target_layout="full",
                        dst_trunk="fl2va", basis_dir=d, log=lambda *_: None)
    odd = make_lora(tmp_path / "w.safetensors", width=64)
    with pytest.raises(LA.AdalnError, match="64-wide"):
        LA.convert_file(odd, str(tmp_path / "o2.safetensors"), target_layout="full",
                        dst_trunk="fl2va", basis_dir=d, log=lambda *_: None)
    full = make_lora(tmp_path / "f.safetensors", width=FULL)
    with pytest.raises(LA.AdalnError, match="already"):
        LA.convert_file(full, str(tmp_path / "o3.safetensors"), target_layout="full",
                        dst_trunk="fl2va", basis_dir=d, log=lambda *_: None)
    with pytest.raises(LA.AdalnError, match="PDD node pack"):
        LA.load_basis(str(tmp_path / "nowhere.safetensors"), "fl2va")


def test_refit_measures_the_error_against_the_models_own_embedding(tmp_path, bases):
    """The clean-room route: solve the basis from a (synthetic) full
    checkpoint's time embedder and report the TRUE error, not just the math."""
    d, B = bases
    rng = np.random.default_rng(3)
    te = {"proj_in.weight": 0.3 * rng.standard_normal((32, 16)), "proj_in.bias": np.zeros(32),
          "proj_out.weight": 0.05 * rng.standard_normal((FULL, 32)), "proj_out.bias": np.zeros(FULL)}
    ckpt = write_st(tmp_path / "full.safetensors",
                    {"time_embedder." + k: ("F32", v) for k, v in te.items()}
                    | {"blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((4, FULL)))})
    # a table that describes this embedding well: its top principal coordinates
    t = np.arange(ROWS) / (ROWS - 1)
    e = LA.silu_time_embedding({k: v.astype(np.float32).astype(np.float64) for k, v in te.items()}, t)
    u, s, vt = np.linalg.svd(e - e.mean(0), full_matrices=False)
    table = u[:, :W] * s[:W]
    np.save(tmp_path / "table.npy", table)
    src = make_lora(tmp_path / "x.safetensors", width=W)
    rep = LA.convert_file(src, str(tmp_path / "x.out.safetensors"), target_layout="full",
                          dst_trunk="fl2va", src_trunk="fl2va", basis_dir=d,
                          refit={"fl2va": ckpt}, table_from={"fl2va": str(tmp_path / "table.npy")},
                          max_rel_error=0.5, log=lambda *_: None)
    assert rep["rel_error_vs_model"] is not None and rep["rel_error_vs_model"] < 0.5
    # A random 32-wide MLP's principal components decay fast, so this fixture's
    # V is poorly conditioned in its tail and the math is only good to ~1e-6
    # here. The real bases are not like that (V's singular values sit within
    # 0.2% of 1) — the exactness tests above use a well-conditioned basis.
    assert rep["rel_error_math"] < 1e-4
    assert rep["basis"]["fl2va"]["source"].startswith("refit")


def test_the_time_embedding_is_cos_before_sin_with_a_silu_on_top():
    te = {"proj_in.weight": np.eye(4), "proj_in.bias": np.zeros(4),
          "proj_out.weight": np.eye(4), "proj_out.bias": np.zeros(4)}
    got = LA.silu_time_embedding(te, np.array([0.5]))[0]
    freqs = np.exp(-np.log(10000.0) * np.arange(2) / 2)
    emb = np.concatenate([np.cos(0.5 * freqs), np.sin(0.5 * freqs)])
    silu = lambda x: x / (1 + np.exp(-x))  # noqa: E731
    assert np.allclose(got, silu(silu(emb)))


def test_sibling_names_are_deterministic_and_do_not_stack():
    assert LA.sibling_name("h3_style_v1.safetensors", "full", "fl2va") \
        == "h3_style_v1.adaln-full-fl2va.safetensors"
    once = LA.sibling_name("x.safetensors", "table", "ref2va")
    assert LA.sibling_name(once, "full", "fl2va") == "x.adaln-full-fl2va.safetensors"


def test_the_trunk_hint_reads_base_fields_before_free_text():
    assert LA.trained_trunk_hint({"ss_base_model_version": "minimax_h3_ref2va"})[0] == "ref2va"
    both = {"ss_base_model_version": "minimax_h3_fl2va_pruned", "note": "also fine on ref2va"}
    assert LA.trained_trunk_hint(both)[0] == "fl2va"
    assert LA.trained_trunk_hint({})[0] == "fl2va"


def test_the_adaln_width_agrees_with_the_desktop_probe_case_for_case():
    """`src/lib/loraProbe.ts` decides the same width at download time off the
    same fixture — the picker's 'fits' and the render's conversion must agree."""
    here = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    with open(os.path.join(here, "src", "lib", "__fixtures__", "lora_headers.json")) as f:
        cases = json.load(f)["cases"]
    assert len(cases) >= 6
    for c in cases:
        hdr = {k: {"dtype": "BF16", "shape": v, "data_offsets": [0, 0]} for k, v in c["tensors"].items()}
        assert LA.adaln_width(hdr) == c["adaln_width"], c["name"]
        assert len(LA.adaln_modules(hdr)[0]) == c["adaln_modules"], c["name"]


# ── the checkpoint side and the render-time check ─────────────────────────

def write_gguf(path, names):
    def s(x):
        x = x.encode()
        return struct.pack("<Q", len(x)) + x
    b = b"GGUF" + struct.pack("<I", 3) + struct.pack("<Q", len(names)) + struct.pack("<Q", 3)
    b += s("general.architecture") + struct.pack("<I", 8) + s("minimax_h3")
    b += s("general.alignment") + struct.pack("<I", 4) + struct.pack("<I", 32)
    b += s("some.array") + struct.pack("<I", 9) + struct.pack("<I", 5) + struct.pack("<Q", 3) + b"\0" * 12
    for n in names:
        b += s(n) + struct.pack("<I", 2) + struct.pack("<QQ", 4, 4) + struct.pack("<I", 0) + struct.pack("<Q", 0)
    with open(path, "wb") as f:
        f.write(b)
    return str(path)


def test_checkpoint_layout_reads_names_in_both_container_formats(tmp_path):
    full = write_gguf(tmp_path / "q4.gguf", ["time_embedder.proj_in.weight",
                                             "blocks.0.adaln_proj.linear.weight"])
    assert LA.checkpoint_layout(full) == ("full", None)
    table = write_st(tmp_path / "p.safetensors", {LA.TABLE_KEY: ("F32", np.zeros((ROWS, W))),
                                                  "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((4, W)))})
    assert LA.checkpoint_layout(table) == ("table", W)
    other = write_st(tmp_path / "wan.safetensors", {"time_embedding.0.weight": ("F32", np.zeros((2, 2)))})
    assert LA.checkpoint_layout(other) == (None, None)


def _comfy_tree(tmp_path, basis_seed=0):
    root = tmp_path / "ComfyUI"
    (root / "models" / "loras").mkdir(parents=True)
    (root / "models" / "diffusion_models").mkdir(parents=True)
    make_bases(str(root / "custom_nodes" / LA.PDD_PACK_DIR / "adaln_basis"), seed=basis_seed)
    return root


def test_fit_on_the_desktop_converts_once_and_then_reuses(tmp_path):
    root = _comfy_tree(tmp_path)
    loras = str(root / "models" / "loras")
    make_lora(os.path.join(loras, "hub.safetensors"), width=W)
    ckpt = write_st(root / "models" / "diffusion_models" / "full.safetensors",
                    {"time_embedder.proj_out.weight": ("F32", np.zeros((2, 2))),
                     "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, 2)))})
    logs = []
    got = LA.fit_to_checkpoint("hub.safetensors", loras, ckpt, "t2v", policy="auto",
                               comfy_root=str(root), log=logs.append)
    assert got == "hub.adaln-full-fl2va.safetensors"
    assert os.path.exists(os.path.join(loras, got))
    assert LA.converted_report(os.path.join(loras, got))["to"] == "full-fl2va"
    logs.clear()
    assert LA.fit_to_checkpoint("hub.safetensors", loras, ckpt, "t2v", policy="auto",
                                comfy_root=str(root), log=logs.append) == got
    assert "rendering its converted sibling" in logs[0]
    # r2v loads ref2va, and gets its own trunk's file
    assert LA.fit_to_checkpoint("hub.safetensors", loras, ckpt, "r2v", policy="auto",
                                comfy_root=str(root), log=logs.append) == "hub.adaln-full-ref2va.safetensors"


def test_fit_on_the_pod_only_reports(tmp_path):
    root = _comfy_tree(tmp_path)
    loras = str(root / "models" / "loras")
    make_lora(os.path.join(loras, "gx.safetensors"), width=W)
    ckpt = write_st(root / "models" / "diffusion_models" / "full.safetensors",
                    {"time_embedder.proj_out.weight": ("F32", np.zeros((2, 2))),
                     "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, 2)))})
    logs = []
    assert LA.fit_to_checkpoint("gx.safetensors", loras, ckpt, "t2v", policy="warn",
                                comfy_root=str(root), log=logs.append) == "gx.safetensors"
    assert "partial" in logs[0] and "convert_h3_adaln_lora" in logs[0]
    assert os.listdir(loras) == ["gx.safetensors"]          # nothing written
    assert LA.fit_to_checkpoint("gx.safetensors", loras, ckpt, "t2v", policy="off",
                                comfy_root=str(root), log=logs.append) == "gx.safetensors"


def test_fit_reads_which_trunks_table_a_table_checkpoint_carries(tmp_path):
    """A full-layout hub adapter on a TABLE checkpoint: the target trunk is the
    one whose table the checkpoint actually holds (the hybrid is table layout
    on an r2v-only entry) — not the mode's guess."""
    root = _comfy_tree(tmp_path)
    loras = str(root / "models" / "loras")
    make_lora(os.path.join(loras, "full_hub.safetensors"), width=FULL)
    ref = LA.load_basis(str(root / "custom_nodes" / LA.PDD_PACK_DIR / "adaln_basis" /
                            "basis_ref2va.safetensors"), "ref2va")
    ckpt = write_st(root / "models" / "diffusion_models" / "pruned.safetensors",
                    {LA.TABLE_KEY: ("F32", ref.table),
                     "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, W)))})
    got = LA.fit_to_checkpoint("full_hub.safetensors", loras, ckpt, "t2v", policy="auto",
                               comfy_root=str(root), log=lambda *_: None)
    assert got == "full_hub.adaln-table-ref2va.safetensors"
    stranger = write_st(root / "models" / "diffusion_models" / "odd.safetensors",
                        {LA.TABLE_KEY: ("F32", np.ones((ROWS, W))),
                         "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, W)))})
    logs = []
    assert LA.fit_to_checkpoint("full_hub.safetensors", loras, stranger, "t2v", policy="auto",
                                comfy_root=str(root), log=logs.append) == "full_hub.safetensors"
    assert "matches neither" in logs[0]


def test_fit_leaves_matching_and_non_h3_adapters_alone(tmp_path):
    root = _comfy_tree(tmp_path)
    loras = str(root / "models" / "loras")
    make_lora(os.path.join(loras, "whole.safetensors"), width=FULL)
    write_st(os.path.join(loras, "attn_only.safetensors"),
             {"diffusion_model.blocks.0.attn.qkv_proj.lora_A.weight": ("F32", np.ones((4, 32)))})
    ckpt = write_st(root / "models" / "diffusion_models" / "full.safetensors",
                    {"time_embedder.proj_out.weight": ("F32", np.zeros((2, 2))),
                     "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, 2)))})
    for name in ("whole.safetensors", "attn_only.safetensors"):
        assert LA.fit_to_checkpoint(name, loras, ckpt, "t2v", policy="auto",
                                    comfy_root=str(root), log=pytest.fail) == name


def test_fit_without_a_basis_renders_the_original_and_says_why(tmp_path):
    root = tmp_path / "ComfyUI"
    (root / "models" / "loras").mkdir(parents=True)
    loras = str(root / "models" / "loras")
    make_lora(os.path.join(loras, "hub.safetensors"), width=W)
    ckpt = write_st(tmp_path / "full.safetensors",
                    {"time_embedder.proj_out.weight": ("F32", np.zeros((2, 2))),
                     "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, 2)))})
    logs = []
    assert LA.fit_to_checkpoint("hub.safetensors", loras, str(ckpt), "t2v", policy="auto",
                                comfy_root=str(root), log=logs.append) == "hub.safetensors"
    assert "PDD node pack" in logs[-1]


def test_the_module_imports_nothing_heavy_at_module_level():
    """resolve.py imports this on the desktop's bundled Python, which may have
    only `requests`: numpy must stay inside the functions."""
    src = open(LA.__file__).read()
    top = [ln for ln in src.splitlines() if ln.startswith(("import ", "from "))]
    assert not [ln for ln in top if "numpy" in ln or "torch" in ln or "safetensors" in ln]


def test_fit_subcommand_answers_on_its_last_stdout_line(tmp_path, capsys):
    """`lorafile.rs` reads the LAST stdout line as JSON and relays stderr as the
    log — so nothing but the answer may reach stdout."""
    root = _comfy_tree(tmp_path)
    loras = str(root / "models" / "loras")
    make_lora(os.path.join(loras, "hub.safetensors"), width=W)
    ckpt = write_st(root / "models" / "diffusion_models" / "full.safetensors",
                    {"time_embedder.proj_out.weight": ("F32", np.zeros((2, 2))),
                     "blocks.0.adaln_proj.linear.weight": ("F32", np.zeros((2, 2)))})
    assert LA.main(["fit", "--lora-dir", loras, "--lora", "hub.safetensors", "--checkpoint", ckpt,
                    "--mode", "r2v", "--comfy-root", str(root)]) == 0
    out = capsys.readouterr()
    assert json.loads(out.out.strip().splitlines()[-1]) == {"file": "hub.adaln-full-ref2va.safetensors"}
    assert len(out.out.strip().splitlines()) == 1
    assert "converting it once" in out.err


def test_the_cli_converts_both_trunks_and_skips_what_exists(tmp_path, capsys):
    d = make_bases(str(tmp_path / "basis"))
    src = make_lora(tmp_path / "gx.safetensors", width=W)
    assert LA.main([src, "--to", "full", "--basis-dir", d]) == 0
    assert os.path.exists(tmp_path / "gx.adaln-full-fl2va.safetensors")
    assert os.path.exists(tmp_path / "gx.adaln-full-ref2va.safetensors")
    assert LA.main([src, "--to", "full", "--basis-dir", d, "--if-missing"]) == 0
    assert capsys.readouterr().out.count("skipped") == 2
    assert LA.main([str(tmp_path / "missing.safetensors"), "--basis-dir", d]) == 1
