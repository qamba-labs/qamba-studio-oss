"""H3 LoRA AdaLN layout conversion, and the header reading it rests on.

WHY THIS EXISTS. MiniMax H3 ships in two AdaLN layouts, and an adapter trained
on one of them is partial on the other:

- The FULL layout (the pod's `minimax_h3_{fl2va,ref2va}_int8_convrot`, the
  desktop's unpruned and GGUF rungs) feeds every `adaln_proj.linear` the
  2688-wide `silu(time_embedder(t))`.
- The TABLE layout (Comfy-Org's `*_pruned_int8_convrot`, the desktop's
  recommended rung, the fl2va+ref2va hybrid) replaces the time embedder with
  `adaln_t_table` [1025, 8]: eight curve coordinates per timestep, linearly
  interpolated at `t * 1024`, and every `adaln_proj.linear` takes those 8.

So an adapter trained on the table layout (`lora_A` [r, 8]) logs `ERROR lora … adaln_proj … shape '[96768, 2688]' is
invalid for input of size 774144` fifty times on the pod (774144 = 96768 x 8)
and ComfyUI applies everything EXCEPT the AdaLN modulation. The mirror case is
a hub adapter trained on the full layout picked on the desktop's pruned rung.

THE MATH, and why the result is exact rather than approximate. The two layouts
are related by an affine map on the embedding:

    e(t) = silu(t_emb(t))  ~=  c + V @ tau(t)          V [2688, 8], c [2688]

fitted by least squares over the 1025 table rows (residual ~1.4e-5 for both
trunks). A LoRA module contributes `B @ A @ s(t)` to the AdaLN output, where
`s` is whatever that layout's `adaln_proj.linear` reads. Write the source
coordinates as an affine function of the target's, `s ~= L @ d + o`; then

    B @ A @ s  =  B @ (A @ L) @ d  +  B @ (A @ o)

i.e. a new down-projection `A @ L` of the SAME rank, plus a constant that
ComfyUI's LoRA loader accepts as `<prefix>.diff_b` and adds to the layer's
bias (both layouts carry a bias on every `adaln_proj.linear`, read off the
checkpoint headers). On the fitted curve the identity is exact to float
precision; what separates it from the real model is only the basis fit's own
residual, which the report states. `L` and `o` for each direction:

    table(X) -> full(X)   L = pinv(V_X)        o = -pinv(V_X) @ c_X
    full(X)  -> table(X)  L = V_X              o = c_X

and across trunks the two tables are aligned first (`tau_X ~= H @ tau_Y + h`,
least squares over the grid; the fl2va and ref2va tables align to ~5e-5). That
preserves the adapter's AdaLN delta as a function of the TIMESTEP, which is
the one thing the two trunks share — their embeddings differ by ~8%, so
reusing one trunk's conversion on the other would be off by that much.

WHERE THE BASIS COMES FROM. Either of two sources, and neither is WanGP's
(Maestro's conversion code and its affine packages are WanGP Community
License 2.0, which restricts hosted commercial use; nothing here reads them):

- The PDD pack's own Apache-2.0 basis files
  (Jalen-Brunson/ComfyUI-MiniMax-H3-PDD-Acc, `adaln_basis/basis_{trunk}`,
  commit 311a65d — the commit both planes install), which store `c`, `V` and
  the canonical `adaln_t_table` per trunk. Their tables are byte-identical to
  Comfy-Org's pruned checkpoints' (checked by ranged read), and the pack
  documents that exactly one table exists per trunk across every pruned
  release.
- A self-fit (`refit_basis`): the full checkpoint's own `time_embedder`
  evaluated on the table's grid, solved by least squares. That needs only
  weights the studio already has, and it also measures the TRUE residual.

STORAGE. The converted tensors are written as F32 by default. `A @ L` and the
bias term partly cancel (the embedding carries a constant component), so bf16
rounding that costs the original file ~2e-3 costs the converted delta ~7e-3;
F32 costs ~1e-7. The file grows by a few tens of MB on a multi-GB adapter.

IMPORT DISCIPLINE. The desktop bundles this directory to a Python that may
have only `requests`, so this module imports nothing third-party at module
level: header reading and the probe are stdlib, and numpy is imported inside
the math. `resolve.py` imports it for the render-time check.
"""
import hashlib
import json
import os
import re
import struct

FULL_WIDTH = 2688
TABLE_KEY = "adaln_t_table"
TRUNKS = ("fl2va", "ref2va")
PDD_PACK_DIR = "ComfyUI-MiniMax-H3-PDD-Acc"
# SHA-256 of the pack's basis files at commit 311a65d, which is the commit
# `engine.rs` pins and the one fetched when this module was written. A
# different file is not refused (the pack may legitimately re-bake it) — its
# own residual and table are what the conversion trusts — but the report says
# it is not the file these numbers were measured against.
PINNED_BASIS_SHA256 = {
    "fl2va": "941891e20f36c5f7c244901c5792424e24023431371773def8d49ea6501e4889",
    "ref2va": "1be1d0fede715bc31255aeb2bea7c896416668d069d58cb4896f5ab2b3829c2c",
}
# A header larger than this is not a LoRA header; refusing it keeps a corrupt
# length word from asking for gigabytes of JSON.
MAX_HEADER_BYTES = 64 * 1024 * 1024
DEFAULT_MAX_REL_ERROR = 1e-3
CONVERTER_VERSION = 1

# Every A/B spelling ComfyUI's LoRA loader accepts (comfy/weight_adapter/
# lora.py), as (up, down) suffixes after the module prefix. ".lora_B" is last
# because the others are longer strings that end differently.
PAIR_SUFFIXES = (
    (".lora_up.weight", ".lora_down.weight"),
    ("_lora.up.weight", "_lora.down.weight"),
    (".lora_B.weight", ".lora_A.weight"),
    (".lora.up.weight", ".lora.down.weight"),
    (".lora_B.default.weight", ".lora_A.default.weight"),
    (".lora_linear_layer.up.weight", ".lora_linear_layer.down.weight"),
    (".lora_B", ".lora_A"),
)
# A module targets an AdaLN projection when its prefix ends like this — the
# dotted spelling (diffusers, `diffusion_model.blocks.12.adaln_proj.linear`) or
# kohya's flattened one (`lora_unet_blocks_12_adaln_proj_linear`). The final
# layer has an `adaln_proj` too and reads the same embedding.
_ADALN_PREFIX = re.compile(r"adaln_proj[._]linear$")
# Formats whose AdaLN part cannot be expressed as a new down-projection plus a
# bias. DoRA renormalises against the BASE weight's column norms, which differ
# between the layouts; LoKr/LoHa would have to be materialised first; a LoCon
# mid and a full `.diff` are not low-rank pairs at all.
_UNSUPPORTED_SUFFIXES = (".dora_scale", ".lora_mid.weight", ".diff",
                         ".lokr_w1", ".lokr_w2", ".lokr_w1_a", ".lokr_w1_b",
                         ".lokr_w2_a", ".lokr_w2_b", ".hada_w1_a", ".hada_w1_b",
                         ".hada_w2_a", ".hada_w2_b")


class AdalnError(RuntimeError):
    """A conversion that cannot be done faithfully. The message is a sentence
    for the person running it, never a traceback."""


def _np():
    try:
        import numpy
    except ImportError as e:  # the desktop's utilities-only Python
        raise AdalnError(
            "converting an AdaLN layout needs numpy, which this Python does not "
            "have — it ships with the local engine's ComfyUI, or run "
            "scripts/convert_h3_adaln_lora.py where ComfyUI is installed") from e
    return numpy


# ── safetensors, read and written without the safetensors package ─────────

def read_header(path):
    """(header_length, {tensor: {dtype, shape, data_offsets}}, metadata)."""
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            raw = fh.read(8)
            if len(raw) < 8:
                raise AdalnError(f"{os.path.basename(path)} is too short to be a safetensors file")
            n = struct.unpack("<Q", raw)[0]
            if n < 2 or n > MAX_HEADER_BYTES or 8 + n > size:
                raise AdalnError(f"{os.path.basename(path)} is not a safetensors file "
                                 f"(header length {n} against a {size}-byte file)")
            hdr = json.loads(fh.read(n).decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
        raise AdalnError(f"could not read {os.path.basename(path)}'s header: {e}") from e
    if not isinstance(hdr, dict):
        raise AdalnError(f"{os.path.basename(path)}'s header is not a JSON object")
    meta = hdr.pop("__metadata__", None)
    return n, hdr, (meta if isinstance(meta, dict) else {})


_FLOAT_DTYPES = {"F64": 8, "F32": 4, "F16": 2, "BF16": 2}


def _decode(raw, dtype, shape):
    np = _np()
    if dtype == "BF16":
        arr = (np.frombuffer(raw, dtype="<u2").astype(np.uint32) << 16).view(np.float32)
    elif dtype == "F16":
        arr = np.frombuffer(raw, dtype="<f2")
    elif dtype == "F32":
        arr = np.frombuffer(raw, dtype="<f4")
    elif dtype == "F64":
        arr = np.frombuffer(raw, dtype="<f8")
    else:
        raise AdalnError(f"a {dtype} tensor is not a float type this converter reads")
    return arr.astype(np.float64).reshape(shape)


def _encode(arr, dtype):
    np = _np()
    a = np.ascontiguousarray(arr, dtype=np.float64)
    if not np.isfinite(a).all():
        raise AdalnError("the converted tensor is not finite — the basis or the "
                         "adapter is corrupt; nothing was written")
    if dtype == "F32":
        return a.astype("<f4").tobytes()
    if dtype == "F16":
        return a.astype("<f2").tobytes()
    if dtype == "F64":
        return a.astype("<f8").tobytes()
    if dtype == "BF16":
        # round to nearest even, on the float32 bit pattern
        u = a.astype(np.float32).view(np.uint32).astype(np.uint64)
        u = (u + (((u >> 16) & 1) + 0x7FFF)) >> 16
        return u.astype("<u2").tobytes()
    raise AdalnError(f"cannot write {dtype}")


def read_tensor(path, n, info):
    """One tensor, as float64, reading only its own bytes."""
    s, e = info["data_offsets"]
    with open(path, "rb") as fh:
        fh.seek(8 + n + s)
        raw = fh.read(e - s)
    if len(raw) != e - s:
        raise AdalnError(f"{os.path.basename(path)} is truncated")
    return _decode(raw, info["dtype"], info["shape"])


def write_safetensors(dst, src, n, header, metadata, replace=None, add=None):
    """Write `dst` as `src` with some tensors replaced and some added.

    STREAMING: untouched tensors are copied byte for byte in chunks, so a
    2.3GB adapter is never held in memory. The data region keeps the source's
    order (replacements in place, additions after), the header is padded to a
    multiple of 8 as every standard writer does, and the file lands through a
    temp name and `os.replace`, so a crash leaves no half-file under the name a
    loader would pick up. `replace`/`add` map name -> (dtype, shape, bytes).
    """
    replace, add = replace or {}, add or {}
    order = sorted(header, key=lambda k: header[k]["data_offsets"][0])
    layout, off = {}, 0
    for k in order:
        if k in replace:
            dt, shape, blob = replace[k]
            size = len(blob)
        else:
            dt, shape = header[k]["dtype"], header[k]["shape"]
            size = header[k]["data_offsets"][1] - header[k]["data_offsets"][0]
        layout[k] = {"dtype": dt, "shape": list(shape), "data_offsets": [off, off + size]}
        off += size
    for k, (dt, shape, blob) in add.items():
        if k in layout:
            raise AdalnError(f"refusing to add {k}: the file already has it")
        layout[k] = {"dtype": dt, "shape": list(shape), "data_offsets": [off, off + len(blob)]}
        off += len(blob)
    body = dict(layout)
    body["__metadata__"] = {str(k): str(v) for k, v in (metadata or {}).items()}
    text = json.dumps(body, separators=(",", ":")).encode("utf-8")
    text += b" " * ((8 - len(text) % 8) % 8)

    tmp = f"{dst}.{os.getpid()}.part"
    try:
        with open(src, "rb") as fin, open(tmp, "wb") as fout:
            fout.write(struct.pack("<Q", len(text)))
            fout.write(text)
            for k in order:
                if k in replace:
                    fout.write(replace[k][2])
                    continue
                s, e = header[k]["data_offsets"]
                fin.seek(8 + n + s)
                left = e - s
                while left:
                    chunk = fin.read(min(left, 16 << 20))
                    if not chunk:
                        raise AdalnError(f"{os.path.basename(src)} is truncated")
                    fout.write(chunk)
                    left -= len(chunk)
            for k, (_dt, _shape, blob) in add.items():
                fout.write(blob)
        os.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


# ── what the adapter's AdaLN modules look like ────────────────────────────

def adaln_modules(header):
    """The adapter's AdaLN LoRA modules, and any AdaLN part it cannot convert.

    Returns (modules, unsupported): each module a dict with prefix, up/down
    keys, alpha key (or None), rank, in_width and out_dim; `unsupported` the
    AdaLN keys in a format this cannot re-express, named so the refusal can
    say which.
    """
    mods, unsupported, seen = [], [], set()
    for key in header:
        for up_sfx, down_sfx in PAIR_SUFFIXES:
            if not key.endswith(up_sfx):
                continue
            prefix = key[: -len(up_sfx)]
            if not _ADALN_PREFIX.search(prefix) or prefix in seen:
                continue
            down = prefix + down_sfx
            if down not in header:
                continue
            seen.add(prefix)
            up_shape, down_shape = header[key]["shape"], header[down]["shape"]
            if len(up_shape) != 2 or len(down_shape) != 2 or up_shape[1] != down_shape[0]:
                raise AdalnError(f"{prefix}: up {up_shape} and down {down_shape} are not a "
                                 f"rank-r pair")
            alpha = prefix + ".alpha"
            mods.append({
                "prefix": prefix, "up": key, "down": down,
                "alpha": alpha if alpha in header else None,
                "diff_b": prefix + ".diff_b" if prefix + ".diff_b" in header else None,
                "rank": int(down_shape[0]), "in_width": int(down_shape[1]),
                "out_dim": int(up_shape[0]),
            })
    for key in header:
        if "adaln_proj" not in key:
            continue
        if any(key.endswith(s) for s in _UNSUPPORTED_SUFFIXES):
            unsupported.append(key)
    mods.sort(key=lambda m: m["prefix"])
    return mods, sorted(unsupported)


def adaln_width(header, table_width=8):
    """The AdaLN input width an adapter was trained against, or None when it
    carries no AdaLN LoRA at all. 8 is the table layout, 2688 the full one;
    anything else is returned as-is for the caller to call unknown. Mixed
    widths inside one file raise — that is a corrupt or spliced adapter."""
    mods, _ = adaln_modules(header)
    widths = {m["in_width"] for m in mods}
    if not widths:
        return None
    if len(widths) > 1:
        raise AdalnError(f"the adapter's AdaLN modules disagree about their input width "
                         f"({sorted(widths)})")
    return widths.pop()


def layout_for_width(width, table_width=8):
    if width == FULL_WIDTH:
        return "full"
    if width == table_width:
        return "table"
    return None


def trained_trunk_hint(metadata):
    """Which trunk a TABLE-trained adapter's table belongs to, from whatever
    its metadata says. Defaults to fl2va: that is the checkpoint every
    table-trained H3 adapter here was published against (one author says so
    outright), and the choice is reported rather than silent.

    The base-model fields are read first, because free text routinely names
    both trunks ("trained on fl2va, also fine on ref2va"); the whole blob is
    consulted only when those say nothing, and only when it names ONE."""
    meta = metadata or {}
    based = " ".join(str(v) for k, v in meta.items() if "base" in str(k).lower()).lower()
    for text, where in ((based, "its base-model field"), (json.dumps(meta).lower(), "its metadata")):
        ref = "ref2v" in text
        fl = "fl2v" in text
        if ref != fl:
            trunk = "ref2va" if ref else "fl2va"
            return trunk, f"{where} names {trunk}"
    return "fl2va", "no single trunk in the metadata — assumed fl2va, the published training base"


# ── the checkpoint side: which layout will read the adapter ───────────────

def _gguf_tensor_names(path):
    """Tensor names from a GGUF header, reading only the header."""
    with open(path, "rb") as fh:
        if fh.read(4) != b"GGUF":
            raise AdalnError(f"{os.path.basename(path)} is not a GGUF file")

        def u32():
            return struct.unpack("<I", fh.read(4))[0]

        def u64():
            return struct.unpack("<Q", fh.read(8))[0]

        def text():
            n = u64()
            if n > 1 << 20:
                raise AdalnError("implausible GGUF string length")
            return fh.read(n).decode("utf-8", "replace")

        sizes = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}

        def skip(t):
            if t == 8:
                text()
            elif t == 9:
                et, count = u32(), u64()
                if et in sizes:
                    fh.seek(sizes[et] * count, 1)
                else:
                    for _ in range(count):
                        skip(et)
            elif t in sizes:
                fh.seek(sizes[t], 1)
            else:
                raise AdalnError(f"unknown GGUF value type {t}")

        u32()  # version
        n_tensors, n_kv = u64(), u64()
        for _ in range(n_kv):
            text()
            skip(u32())
        names = []
        for _ in range(n_tensors):
            names.append(text())
            dims = u32()
            fh.seek(8 * dims + 4 + 8, 1)
        return names


def checkpoint_layout(path):
    """("table" | "full" | None, table_width) for a checkpoint on disk —
    `table_width` only for the table layout (a full checkpoint has none).

    Read off the tensor NAMES alone (stdlib, header only), which is what
    decides it: `adaln_t_table` is the table layout, `time_embedder.*` the full
    one, and neither — or no `adaln_proj` at all — is not H3. The GGUF rungs
    are header-probed as full layout, and are read the same way."""
    if path.endswith(".gguf"):
        names, shapes = _gguf_tensor_names(path), {}
    else:
        _, hdr, _ = read_header(path)
        names, shapes = list(hdr), {k: v.get("shape") for k, v in hdr.items()}
    if not any("adaln_proj" in k for k in names):
        return None, None
    table_key = next((k for k in names if k.endswith(TABLE_KEY)), None)
    if table_key:
        shape = shapes.get(table_key) or [0, 8]
        return "table", int(shape[-1])
    if any("time_embedder." in k for k in names):
        return "full", None
    return None, None


def checkpoint_table(path):
    """A table-layout safetensors checkpoint's own `adaln_t_table` (numpy)."""
    return load_table(path)


# ── the basis ─────────────────────────────────────────────────────────────

class Basis:
    """silu(t_emb(t)) ~= c + V @ table(t) for one trunk, with its provenance."""

    def __init__(self, trunk, c, V, table, *, residual=None, source="", sha256=None,
                 true_embedding=None):
        self.trunk, self.c, self.V, self.table = trunk, c, V, table
        self.residual, self.source, self.sha256 = residual, source, sha256
        # rows x 2688 when the basis was refit from a real checkpoint: the
        # model's actual embedding on the grid, used to measure the true error
        self.true_embedding = true_embedding

    @property
    def width(self):
        return int(self.table.shape[1])

    def fitted_embedding(self):
        return self.table @ self.V.T + self.c


def default_basis_path(trunk, comfy_root=None):
    # The pod's ComfyUI lives at /home/ubuntu/ComfyUI (infra's own default);
    # the worker and the desktop's planner both export COMFY_ROOT.
    root = comfy_root or os.environ.get("COMFY_ROOT") or "/home/ubuntu/ComfyUI"
    base = os.environ.get("QAMBA_ADALN_BASIS_DIR") or os.path.join(
        root, "custom_nodes", PDD_PACK_DIR, "adaln_basis")
    return os.path.join(base, f"basis_{trunk}.safetensors")


def load_basis(path, trunk):
    np = _np()
    if not os.path.exists(path):
        raise AdalnError(
            f"no AdaLN basis for {trunk} at {path} — it ships with the H3 PDD node pack "
            f"({PDD_PACK_DIR}/adaln_basis); install the pack, or pass --refit-from with a "
            f"full {trunk} checkpoint")
    n, hdr, meta = read_header(path)
    for k in ("c", "V", TABLE_KEY):
        if k not in hdr:
            raise AdalnError(f"{path} is not an AdaLN basis file (no '{k}')")
    c, V, table = (read_tensor(path, n, hdr[k]) for k in ("c", "V", TABLE_KEY))
    if c.shape != (FULL_WIDTH,) or V.shape != (FULL_WIDTH, table.shape[1]):
        raise AdalnError(f"{path}: c {c.shape} / V {V.shape} do not fit a "
                         f"{FULL_WIDTH}-wide embedding over a {table.shape[1]}-wide table")
    if meta.get("trunk") and meta["trunk"] != trunk:
        raise AdalnError(f"{path} is the {meta['trunk']} basis, not {trunk}")
    with open(path, "rb") as fh:
        sha = hashlib.sha256(fh.read()).hexdigest()
    try:
        residual = float(meta.get("residual"))
    except (TypeError, ValueError):
        residual = None
    if residual is not None and not np.isfinite(residual):
        residual = None
    return Basis(trunk, c, V, table, residual=residual, source=path, sha256=sha)


def silu_time_embedding(te, t):
    """silu(t_emb(t)) exactly as H3's full model computes the AdaLN input:
    sinusoids (cos before sin, 10000 base) -> proj_in -> silu -> proj_out, and
    the AdaLN projection's own silu on top. `te` holds the four time_embedder
    tensors as float64."""
    np = _np()
    w_in, b_in = te["proj_in.weight"], te["proj_in.bias"]
    w_out, b_out = te["proj_out.weight"], te["proj_out.bias"]
    half = w_in.shape[1] // 2
    freqs = np.exp(-np.log(10000.0) * np.arange(half, dtype=np.float64) / half)
    args = np.asarray(t, dtype=np.float64)[:, None] * freqs[None]
    emb = np.concatenate([np.cos(args), np.sin(args)], axis=1)

    def silu(x):
        return x / (1.0 + np.exp(-x))

    return silu(silu(emb @ w_in.T + b_in) @ w_out.T + b_out)


def read_time_embedder(path):
    """The four fp32 time_embedder tensors of a FULL checkpoint (~60MB read)."""
    n, hdr, _ = read_header(path)
    out = {}
    for short in ("proj_in.weight", "proj_in.bias", "proj_out.weight", "proj_out.bias"):
        key = next((k for k in hdr if k.endswith("time_embedder." + short)), None)
        if key is None:
            raise AdalnError(f"{os.path.basename(path)} has no time_embedder.{short} — "
                             f"it is not a full-layout H3 checkpoint")
        if hdr[key]["dtype"] not in _FLOAT_DTYPES:
            raise AdalnError(f"{key} is {hdr[key]['dtype']}; a refit needs a float time embedder")
        out[short] = read_tensor(path, n, hdr[key])
    return out


def refit_basis(trunk, table, te, source=""):
    """Solve silu(t_emb(t_j)) ~= c + V @ table_j by least squares, t_j = j/(rows-1).

    The clean-room route: nothing but the studio's own checkpoint and the
    table (which every pruned release carries). Returns a Basis that also
    remembers the model's TRUE embedding on the grid, so the conversion's error
    can be measured against what the model will actually feed the adapter."""
    np = _np()
    rows = table.shape[0]
    t = np.arange(rows, dtype=np.float64) / (rows - 1)
    e = silu_time_embedding(te, t)
    X = np.concatenate([np.ones((rows, 1)), table], axis=1)
    sol, *_ = np.linalg.lstsq(X, e, rcond=None)
    resid = float(np.linalg.norm(X @ sol - e) / np.linalg.norm(e))
    return Basis(trunk, sol[0].copy(), sol[1:].T.copy(), table, residual=resid,
                 source=source or "refit", true_embedding=e)


def load_table(path):
    """An `adaln_t_table` from wherever one lives: a table-layout checkpoint or
    a basis file (read by tensor name, only its own bytes) or a bare `.npy`."""
    np = _np()
    if path.endswith(".npy"):
        return np.load(path).astype(np.float64)
    n, hdr, _ = read_header(path)
    key = next((k for k in hdr if k.endswith(TABLE_KEY)), None)
    if key is None:
        raise AdalnError(f"{os.path.basename(path)} carries no {TABLE_KEY}")
    return read_tensor(path, n, hdr[key])


def identify_table_trunk(table, bases):
    """Which trunk a checkpoint's own table belongs to, by value. None when it
    matches neither — then nobody knows what the adapter would be converted
    against, and the caller must not guess."""
    np = _np()
    for trunk, b in bases.items():
        if b.table.shape == table.shape and np.allclose(b.table, table, rtol=0, atol=1e-7):
            return trunk
    return None


# ── the affine map between two layouts, and the conversion itself ─────────

def affine_map(src_layout, src_basis, dst_layout, dst_basis):
    """(L, o, alignment_residual) with  source_coords ~= L @ target_coords + o.

    Built in three pieces so every direction is one formula: the source's
    coordinates as an affine function of its OWN table, the two tables aligned
    (identity within a trunk), and the target's table recovered from the
    target's coordinates. See the module docstring for the four cases."""
    np = _np()
    w = src_basis.width
    if dst_basis.width != w:
        raise AdalnError(f"the two bases have different table widths ({w} vs {dst_basis.width})")
    if src_basis is dst_basis or np.array_equal(src_basis.table, dst_basis.table):
        H, h, align = np.eye(w), np.zeros(w), 0.0
    else:
        X = np.concatenate([dst_basis.table, np.ones((dst_basis.table.shape[0], 1))], axis=1)
        sol, *_ = np.linalg.lstsq(X, src_basis.table, rcond=None)
        H, h = sol[:w].T, sol[w]
        align = float(np.linalg.norm(X @ sol - src_basis.table) / np.linalg.norm(src_basis.table))
    if src_layout == "table":
        P, p = np.eye(w), np.zeros(w)
    else:
        P, p = src_basis.V, src_basis.c
    if dst_layout == "table":
        Q, q0 = np.eye(w), np.zeros(w)
    else:
        Q, q0 = np.linalg.pinv(dst_basis.V), dst_basis.c
    L = P @ H @ Q
    o = P @ h + p - P @ H @ Q @ q0
    return L, o, align


def coords_on_grid(layout, basis, *, true=False):
    """What that layout's AdaLN input is at every grid timestep: the table
    rows, or the embedding — the model's real one when the basis was refit and
    `true` is asked for, the fitted curve otherwise."""
    if layout == "table":
        return basis.table
    if true and basis.true_embedding is not None:
        return basis.true_embedding
    return basis.fitted_embedding()


def delta_rel_error(A, B, scale, S, D, A_new, a, diff_b=None):
    """Relative error of the converted AdaLN delta over the grid.

        sum_j || scale*B@(A_new@d_j) + diff_b - scale*B@(A@s_j) ||^2
        -----------------------------------------------------------
                  sum_j || scale*B@(A@s_j) ||^2

    `a` is the exact bias term in the adapter's rank space (`A @ o`) and
    `diff_b` what was actually stored for it (None: exactly `scale*B@a`). The
    residual is formed in rank space BEFORE it meets B — expanding the square
    instead cancels three large terms and leaves a ~1e-7 floor that reads like
    a conversion error — and B enters only through its r x r Gram matrix, so a
    [96768, r] up-projection never meets a [1025, 96768] product."""
    np = _np()
    G = B.T @ B
    U = D @ A_new.T + a - S @ A.T
    num = scale * scale * np.einsum("ij,jk,ik->", U, G, U)
    if diff_b is not None:
        eps = diff_b - scale * (B @ a)
        num += 2.0 * scale * float(U.sum(axis=0) @ (B.T @ eps)) + U.shape[0] * float(eps @ eps)
    AS = S @ A.T
    den = scale * scale * np.einsum("ij,jk,ik->", AS, G, AS)
    if den <= 0:
        return 0.0 if num <= 1e-30 else float("inf")
    return float(np.sqrt(max(num, 0.0) / den))


def convert_module(A, B, alpha, L, o):
    """(A_new, a, scale) for one module: the new down-projection, and the
    constant it leaves behind in rank space. The stored `diff_b` is
    `scale * B @ a` — ComfyUI scales `lora_B @ lora_A` by alpha/rank but adds
    `diff_b` as it is, so the bias has to carry that factor itself."""
    scale = (float(alpha) / A.shape[0]) if alpha is not None else 1.0
    return A @ L, A @ o, scale


def sibling_name(filename, layout, trunk):
    """`x.safetensors` -> `x.adaln-full-fl2va.safetensors`. Deterministic, so a
    model_map can name it and a second conversion finds the first."""
    stem = filename[:-len(".safetensors")] if filename.endswith(".safetensors") else filename
    stem = re.sub(r"\.adaln-(full|table)-(fl2va|ref2va)$", "", stem)
    return f"{stem}.adaln-{layout}-{trunk}.safetensors"


def convert_file(src, dst, *, target_layout, dst_trunk, src_trunk=None,
                 bases=None, basis_dir=None, refit=None, table_from=None,
                 max_rel_error=DEFAULT_MAX_REL_ERROR, out_dtype="F32", log=print):
    """Convert one adapter's AdaLN modules to `target_layout` on `dst_trunk`.

    `bases` maps trunk -> Basis and is filled in place, so a caller converting
    several files loads (or refits) each trunk once; a missing trunk comes from
    `basis_dir`, else the PDD pack under COMFY_ROOT. `refit` maps trunk -> a
    full checkpoint path: that trunk's basis is then solved from the
    checkpoint's own time embedder and the error is measured against the
    model's real embedding. The table the refit solves against is the basis
    file's, or — with no basis file at all, the fully clean-room route —
    `table_from[trunk]` (a table-layout checkpoint or a `.npy`).

    Refuses, writing nothing, when: the adapter has no AdaLN LoRA, it is
    already in the target layout on that trunk, its AdaLN part is in a format
    that is not a low-rank pair (DoRA, LoKr, LoHa, LoCon mid, full diff), its
    width is neither layout's, or the measured relative error of the converted
    delta exceeds `max_rel_error` — before storage OR after it. Returns the
    report dict that is also stored in the file's metadata.
    """
    np = _np()
    if target_layout not in ("full", "table"):
        raise AdalnError(f"unknown target layout {target_layout!r} (full or table)")
    if dst_trunk not in TRUNKS:
        raise AdalnError(f"unknown trunk {dst_trunk!r} ({' or '.join(TRUNKS)})")
    out_dtype = out_dtype.upper()
    if out_dtype not in _FLOAT_DTYPES and out_dtype != "KEEP":
        raise AdalnError(f"unknown output dtype {out_dtype}")

    n, hdr, meta = read_header(src)
    mods, unsupported = adaln_modules(hdr)
    if unsupported:
        raise AdalnError(
            f"{os.path.basename(src)}'s AdaLN part is in a format that cannot be re-expressed "
            f"as a low-rank pair plus a bias ({', '.join(unsupported[:3])}"
            f"{' …' if len(unsupported) > 3 else ''}) — nothing was written")
    if not mods:
        raise AdalnError(f"{os.path.basename(src)} carries no AdaLN LoRA — it applies whole "
                         f"on either layout and needs no conversion")

    bases = bases if bases is not None else {}
    widths = {m["in_width"] for m in mods}
    if len(widths) != 1:
        raise AdalnError(f"the AdaLN modules disagree about their input width ({sorted(widths)})")
    width = widths.pop()

    def basis(trunk):
        if trunk in bases:
            return bases[trunk]
        path = (os.path.join(basis_dir, f"basis_{trunk}.safetensors") if basis_dir
                else default_basis_path(trunk))
        ckpt = (refit or {}).get(trunk)
        if ckpt:
            if (table_from or {}).get(trunk):
                table = load_table(table_from[trunk])
            else:
                table = load_basis(path, trunk).table
            b = refit_basis(trunk, table, read_time_embedder(ckpt),
                            source=f"refit from {os.path.basename(ckpt)}")
        else:
            b = load_basis(path, trunk)
        bases[trunk] = b
        return b

    dst_basis = basis(dst_trunk)
    src_layout = layout_for_width(width, dst_basis.width)
    if src_layout is None:
        raise AdalnError(f"{os.path.basename(src)}'s AdaLN modules read a {width}-wide input, "
                         f"which is neither the {FULL_WIDTH}-wide full layout nor the "
                         f"{dst_basis.width}-wide table — no basis maps it")
    if src_trunk is None:
        if src_layout == "table":
            src_trunk, why = trained_trunk_hint(meta)
        else:
            src_trunk, why = dst_trunk, "a full-layout adapter is taken as trained on the target trunk"
    else:
        why = "given"
    if src_trunk not in TRUNKS:
        raise AdalnError(f"unknown source trunk {src_trunk!r}")
    if src_layout == target_layout and src_trunk == dst_trunk:
        raise AdalnError(f"{os.path.basename(src)} is already a {target_layout}-layout "
                         f"{dst_trunk} adapter — nothing to convert")
    src_basis = basis(src_trunk)
    L, o, align = affine_map(src_layout, src_basis, target_layout, dst_basis)
    S = coords_on_grid(src_layout, src_basis)
    D_fit = coords_on_grid(target_layout, dst_basis)
    D_true = coords_on_grid(target_layout, dst_basis, true=True)
    S_true = coords_on_grid(src_layout, src_basis, true=True)

    replace, add, worst_math, worst_true, worst_stored = {}, {}, 0.0, 0.0, 0.0
    for m in mods:
        A = read_tensor(src, n, hdr[m["down"]])
        B = read_tensor(src, n, hdr[m["up"]])
        alpha = float(read_tensor(src, n, hdr[m["alpha"]]).reshape(-1)[0]) if m["alpha"] else None
        A_new, a, scale = convert_module(A, B, alpha, L, o)
        bias = scale * (B @ a)
        worst_math = max(worst_math, delta_rel_error(A, B, scale, S, D_fit, A_new, a))
        worst_true = max(worst_true, delta_rel_error(A, B, scale, S_true, D_true, A_new, a))
        a_dt = hdr[m["down"]]["dtype"] if out_dtype == "KEEP" else out_dtype
        a_blob = _encode(A_new, a_dt)
        if m["diff_b"]:
            old = read_tensor(src, n, hdr[m["diff_b"]]).reshape(-1)
            b_dt = hdr[m["diff_b"]]["dtype"] if out_dtype == "KEEP" else out_dtype
            replace[m["diff_b"]] = (b_dt, [bias.shape[0]], _encode(old + bias, b_dt))
        else:
            b_dt = hdr[m["up"]]["dtype"] if out_dtype == "KEEP" else out_dtype
            add[m["prefix"] + ".diff_b"] = (b_dt, [bias.shape[0]], _encode(bias, b_dt))
        replace[m["down"]] = (a_dt, list(A_new.shape), a_blob)
        stored_A = _decode(a_blob, a_dt, A_new.shape)
        stored_b = _decode(_encode(bias, b_dt), b_dt, bias.shape)
        worst_stored = max(worst_stored, delta_rel_error(A, B, scale, S, D_fit, stored_A, a,
                                                         diff_b=stored_b))

    report = {
        "converter": f"qamba lora_adaln v{CONVERTER_VERSION}",
        "source": os.path.basename(src),
        "from": f"{src_layout}-{src_trunk}", "to": f"{target_layout}-{dst_trunk}",
        "source_trunk_reason": why,
        "modules": len(mods), "rank": sorted({m["rank"] for m in mods}),
        "width": f"{width} -> {FULL_WIDTH if target_layout == 'full' else dst_basis.width}",
        "rel_error_math": worst_math, "rel_error_stored": worst_stored,
        "rel_error_vs_model": worst_true if (src_basis.true_embedding is not None
                                             or dst_basis.true_embedding is not None) else None,
        "table_alignment_residual": align,
        "basis": {t: {"source": os.path.basename(b.source) if b.source else "",
                      "residual": b.residual,
                      "sha256": b.sha256,
                      "pinned": (b.sha256 == PINNED_BASIS_SHA256.get(t)) if b.sha256 else None}
                  for t, b in ((src_trunk, src_basis), (dst_trunk, dst_basis))},
        "stored_dtype": out_dtype,
    }
    for label, err in (("before storage", worst_math), ("as stored", worst_stored)):
        if not err <= max_rel_error:
            raise AdalnError(
                f"{os.path.basename(src)}: the converted AdaLN delta differs from the original's "
                f"by {err:.2e} {label} (gate {max_rel_error:.0e}) — nothing was written")
    if report["rel_error_vs_model"] is not None and not report["rel_error_vs_model"] <= max_rel_error:
        raise AdalnError(
            f"{os.path.basename(src)}: against the model's own embedding the converted delta "
            f"is off by {report['rel_error_vs_model']:.2e} (gate {max_rel_error:.0e}) — the "
            f"basis does not describe this checkpoint; nothing was written")

    out_meta = dict(meta)
    out_meta["qamba_adaln"] = json.dumps(report, separators=(",", ":"))
    write_safetensors(dst, src, n, hdr, out_meta, replace=replace, add=add)
    # Read back what landed: a header that does not parse, or a module that
    # did not come back at the new width, is a bug in the writer and must not
    # sit under a name a render will load.
    _, back, _ = read_header(dst)
    back_mods, _ = adaln_modules(back)
    want = FULL_WIDTH if target_layout == "full" else dst_basis.width
    if len(back_mods) != len(mods) or any(bm["in_width"] != want for bm in back_mods):
        os.remove(dst)
        raise AdalnError(f"{os.path.basename(dst)} did not read back as a {want}-wide adapter — removed")
    log(f"[lora_adaln] {report['source']} {report['from']} -> {report['to']}: "
        f"{len(mods)} AdaLN module(s), error {worst_math:.1e} math / {worst_stored:.1e} stored"
        + (f" / {report['rel_error_vs_model']:.1e} vs the model"
           if report["rel_error_vs_model"] is not None else "")
        + f" -> {os.path.basename(dst)}")
    return report


# ── the render-time check ─────────────────────────────────────────────────

POLICIES = ("off", "warn", "auto")
_CACHE = {}
_BASES = {}


def _cached(kind, path, compute):
    """Header facts, cached per file and invalidated by size + mtime — a render
    asks about the same adapter and checkpoint on every block."""
    st = os.stat(path)
    key = (kind, path, st.st_size, st.st_mtime_ns)
    if key not in _CACHE:
        _CACHE[key] = compute(path)
    return _CACHE[key]


def _lora_width(path):
    _, hdr, _ = read_header(path)
    return adaln_width(hdr)


def fit_to_checkpoint(lora_name, lora_dir, ckpt_path, mode, *, policy="warn",
                      comfy_root=None, log=print):
    """The adapter file a render loading `ckpt_path` should splice for
    `lora_name` — the name itself, or its converted sibling.

    Acts only on a LAYOUT mismatch, which is the case ComfyUI answers by
    skipping every AdaLN tensor (the `partial` signature). A same-layout pick
    across trunks is left alone: the fl2va and ref2va tables are 1.8% apart as
    values, the embeddings 8%, and the adapter's attention and MLP deltas
    transfer across trunks as-is in any case.

    `policy`: "off" does nothing; "warn" (the pod's default — there the map
    names the converted file explicitly, which is the contract) logs the
    mismatch and whether a sibling already exists; "auto" (the desktop's,
    where a hub download is in no map) uses the sibling, writing it first when
    it is missing. A conversion that cannot run leaves the original in place
    with a sentence saying so: the render still completes, as partial as it
    always was, and the log says why.
    """
    if policy not in POLICIES:
        raise AdalnError(f"unknown AdaLN policy {policy!r} ({', '.join(POLICIES)})")
    lora_path = os.path.join(lora_dir, lora_name)
    if policy == "off" or not os.path.exists(lora_path) or not os.path.exists(ckpt_path):
        return lora_name
    try:
        width = _cached("width", lora_path, _lora_width)
        if not width:
            return lora_name                       # no AdaLN LoRA: applies whole
        layout, table_width = _cached("layout", ckpt_path, checkpoint_layout)
        if layout is None:
            return lora_name                       # not an H3 checkpoint
        need = FULL_WIDTH if layout == "full" else table_width
        if width == need:
            return lora_name
        src_layout = layout_for_width(width, table_width or 8)
        what = (f"lora '{lora_name}' reads a {width}-wide AdaLN input and "
                f"{os.path.basename(ckpt_path)} feeds {need}")
        if src_layout is None:
            log(f"{what} — no layout has that width, so its AdaLN tensors will be skipped")
            return lora_name
        trunk = "ref2va" if mode == "r2v" else "fl2va"
        sib = sibling_name(lora_name, layout, trunk)
        if os.path.exists(os.path.join(lora_dir, sib)) and policy == "auto":
            log(f"{what} — rendering its converted sibling {sib}")
            return sib
        if policy == "warn":
            have = os.path.exists(os.path.join(lora_dir, sib))
            log(f"{what} — its AdaLN tensors will be skipped (partial). "
                + (f"The converted sibling {sib} is on disk; name it in the model map."
                   if have else
                   f"scripts/convert_h3_adaln_lora.py --to {layout} writes {sib}."))
            return lora_name
        # auto, and the sibling is missing: convert it now
        root = comfy_root or os.environ.get("COMFY_ROOT")
        basis_dir = os.path.dirname(default_basis_path(trunk, root))
        bases = _BASES.setdefault(basis_dir, {})   # one cache per basis location
        if layout == "table":
            # which trunk's table the checkpoint carries is read, not assumed:
            # the fl2va+ref2va hybrid is table layout on an r2v-only entry
            table = checkpoint_table(ckpt_path) if not ckpt_path.endswith(".gguf") else None
            if table is not None:
                for t in TRUNKS:
                    if t not in bases:
                        bases[t] = load_basis(os.path.join(basis_dir, f"basis_{t}.safetensors"), t)
                found = identify_table_trunk(table, bases)
                if found is None:
                    log(f"{what} — the checkpoint's AdaLN table matches neither trunk's "
                        f"basis, so it cannot be converted; rendering it partial")
                    return lora_name
                trunk = found
                sib = sibling_name(lora_name, layout, trunk)
        dst = os.path.join(lora_dir, sib)
        if not os.path.exists(dst):
            log(f"{what} — converting it once to {sib}")
            convert_file(lora_path, dst, target_layout=layout, dst_trunk=trunk,
                         bases=bases, basis_dir=basis_dir, log=log)
        return sib
    except (AdalnError, OSError) as e:
        log(f"lora '{lora_name}': AdaLN check did not complete ({e}) — rendering the original")
        return lora_name


def converted_report(path):
    """The report a converted file carries, or None for an original."""
    try:
        _, _, meta = read_header(path)
    except AdalnError:
        return None
    raw = meta.get("qamba_adaln")
    try:
        return json.loads(raw) if raw else None
    except json.JSONDecodeError:
        return None


# ── the command line (scripts/convert_h3_adaln_lora.py wraps this) ─────────

def fit_main(argv):
    """`lora_adaln.py fit …` — the desktop's composer path. `lorafile.rs`
    runs this with the engine's own Python and reads the LAST stdout line,
    `{"file": …}`; everything said along the way goes to stderr."""
    import argparse
    import sys

    ap = argparse.ArgumentParser(prog="lora_adaln fit")
    ap.add_argument("--lora-dir", required=True)
    ap.add_argument("--lora", required=True)
    ap.add_argument("--checkpoint", required=True)
    ap.add_argument("--mode", default="t2v")
    ap.add_argument("--comfy-root")
    ap.add_argument("--policy", default="auto", choices=POLICIES)
    a = ap.parse_args(argv)
    got = fit_to_checkpoint(a.lora, a.lora_dir, a.checkpoint, a.mode, policy=a.policy,
                            comfy_root=a.comfy_root,
                            log=lambda m: print(f"[lora_adaln] {m}", file=sys.stderr, flush=True))
    print(json.dumps({"file": got}), flush=True)
    return 0


def main(argv=None):
    import argparse
    import sys

    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["fit"]:
        return fit_main(argv[1:])

    ap = argparse.ArgumentParser(
        prog="convert_h3_adaln_lora",
        description="Rewrite an H3 LoRA's AdaLN modules for the other AdaLN layout "
                    "(table <-> full), writing a converted sibling next to it.")
    ap.add_argument("lora", nargs="+", help="adapter .safetensors file(s)")
    ap.add_argument("--to", dest="to", choices=("full", "table"), default="full",
                    help="the layout of the checkpoint that will load it (default: full, the pod's)")
    ap.add_argument("--trunk", action="append", choices=TRUNKS,
                    help="target trunk; repeat for both (default: both)")
    ap.add_argument("--src-trunk", choices=TRUNKS,
                    help="the trunk a table-layout adapter was trained on (default: from its "
                         "metadata, else fl2va)")
    ap.add_argument("--basis-dir", help="directory holding basis_{fl2va,ref2va}.safetensors "
                                        "(default: the H3 PDD pack under $COMFY_ROOT)")
    ap.add_argument("--refit-from", action="append", default=[], metavar="TRUNK=CKPT",
                    help="solve TRUNK's basis from a full checkpoint's own time embedder, and "
                         "measure the error against the model's real embedding")
    ap.add_argument("--table-from", action="append", default=[], metavar="TRUNK=PATH",
                    help="for a refit with no basis file: TRUNK's adaln_t_table from a "
                         "table-layout (pruned) checkpoint or a .npy")
    ap.add_argument("--out-dir", help="where to write (default: beside each source)")
    ap.add_argument("--max-rel-error", type=float, default=DEFAULT_MAX_REL_ERROR)
    ap.add_argument("--dtype", default="F32", help="F32 (default), BF16, F16, F64 or keep")
    ap.add_argument("--force", action="store_true", help="rewrite an existing sibling")
    ap.add_argument("--if-missing", action="store_true",
                    help="exit 0 without work when the sibling exists (for fetch scripts)")
    a = ap.parse_args(argv)

    def pairs(items, flag):
        out = {}
        for item in items:
            trunk, _, path = item.partition("=")
            if trunk not in TRUNKS or not path:
                ap.error(f"{flag} wants TRUNK=PATH, got {item!r}")
            out[trunk] = path
        return out

    refit = pairs(a.refit_from, "--refit-from")
    table_from = pairs(a.table_from, "--table-from")
    trunks = a.trunk or list(TRUNKS)
    bases, failed = {}, 0
    for src in a.lora:
        for trunk in trunks:
            name = sibling_name(os.path.basename(src), a.to, trunk)
            dst = os.path.join(a.out_dir or os.path.dirname(os.path.abspath(src)), name)
            if os.path.exists(dst) and not a.force:
                print(f"[lora_adaln] {name} exists — {'skipped' if a.if_missing else 'use --force to rewrite'}")
                continue
            try:
                convert_file(src, dst, target_layout=a.to, dst_trunk=trunk,
                             src_trunk=a.src_trunk, bases=bases, basis_dir=a.basis_dir,
                             refit=refit, table_from=table_from,
                             max_rel_error=a.max_rel_error, out_dtype=a.dtype)
            except AdalnError as e:
                failed += 1
                print(f"[lora_adaln] {os.path.basename(src)} -> {trunk}: {e}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
