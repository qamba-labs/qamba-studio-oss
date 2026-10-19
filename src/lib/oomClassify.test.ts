/**
 * A local render's failure is called a memory failure only on evidence, and
 * the remedies offered are ones that would fit.
 *
 * The desktop used to report every failure as "the graph errored — see the
 * ComfyUI log", throwing away ComfyUI's own execution_error. These pin the
 * error extraction (the twin of worker/comfy.py's _error_detail), each kind
 * against the strings the engines really print, the refusal to classify an
 * ordinary failure, and the remedies against the catalogue's measured rungs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyFailure, executionErrorText, failureMessage, nodeOf,
} from "./oomClassify.ts";
import { oomRemedies, smallerSizes } from "./oomRemedies.ts";
import type { HardwareProfile } from "./desktop.ts";

// The real shape, from a failed pod edit's own history (2026-08-23).
const MESSAGES = [
  ["execution_start", { prompt_id: "906f9b8c" }],
  ["execution_cached", { nodes: ["2", "3"], prompt_id: "906f9b8c" }],
  ["execution_error", {
    prompt_id: "906f9b8c", node_id: "13", node_type: "SamplerCustomAdvanced",
    exception_message: "Allocation on device", exception_type: "torch.OutOfMemoryError",
  }],
];

test("the execution_error entry is what gets reported, not the status stream", () => {
  assert.equal(executionErrorText(MESSAGES),
    "SamplerCustomAdvanced #13: torch.OutOfMemoryError: Allocation on device");
  assert.equal(executionErrorText([["execution_start", {}]]), null);
  assert.equal(executionErrorText("nope"), null);
});

test("a graphics allocator refusal is VRAM, with the node that failed", () => {
  const c = classifyFailure({ message: executionErrorText(MESSAGES) })!;
  assert.equal(c.kind, "vram");
  assert.equal(c.node, "SamplerCustomAdvanced #13");
  for (const m of [
    "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB",
    "RuntimeError: MPS backend out of memory (MPS allocated: 17.8 GB)",
    "CUBLAS_STATUS_ALLOC_FAILED when calling cublasCreate(handle)",
  ]) assert.equal(classifyFailure({ message: m })?.kind, "vram", m);
});

test("an out-of-memory the driver reports without an allocator is 'source unknown'", () => {
  assert.equal(classifyFailure({ message: "RuntimeError: CUDA error: out of memory" })?.kind, "driver");
  assert.equal(classifyFailure({ message: "something ran out of memory" })?.kind, "driver");
});

test("SYSTEM memory is its own kind — a bigger graphics setting does not fix it", () => {
  for (const m of [
    "RuntimeError: [enforce fail at alloc_cpu.cpp:117] DefaultCPUAllocator: not enough memory",
    "MemoryError",
    "std::bad_alloc",
    "numpy.core._exceptions._ArrayMemoryError: Unable to allocate 3.2 GiB for an array",
  ]) assert.equal(classifyFailure({ message: m })?.kind, "ram", m);
});

test("the log tail is read when the message is generic", () => {
  const c = classifyFailure({ message: "KSampler #3: RuntimeError: something",
                              log: "Traceback…\ntorch.OutOfMemoryError: CUDA out of memory\n" })!;
  assert.equal(c.kind, "vram");
  assert.match(c.evidence, /CUDA out of memory/);
});

test("an engine that vanished with no traceback is 'killed', and says 'most likely'", () => {
  const c = classifyFailure({ log: "sampling 12/20\n", engineGone: true })!;
  assert.equal(c.kind, "killed");
  assert.match(failureMessage("", c), /most likely out of memory/);
  // A traceback in the log means it died of something it could name.
  assert.equal(classifyFailure({ log: "Traceback (most recent call last):\n  ValueError", engineGone: true }), null);
});

test("an ordinary failure is NOT a memory failure — no evidence, no claim", () => {
  for (const m of [
    "CLIPLoader #4: SafetensorError: incomplete metadata, file not fully covered",
    "the graph errored — see the ComfyUI log",
    "KSampler #3: ValueError: value_not_in_list",
  ]) assert.equal(classifyFailure({ message: m }), null, m);
  assert.equal(failureMessage("raw", null), "raw");
});

test("a stored message keeps the engine's words after the title, and re-classifies the same", () => {
  const raw = executionErrorText(MESSAGES)!;
  const stored = failureMessage(raw, classifyFailure({ message: raw }));
  assert.match(stored, /^Out of graphics memory — SamplerCustomAdvanced #13/);
  assert.equal(classifyFailure({ message: stored })?.kind, "vram");
  assert.equal(nodeOf(stored), "SamplerCustomAdvanced #13");
});

const rtx4070: HardwareProfile = {
  os: "windows", arch: "x86_64", cpu: "i7", cores: 16, ram_mb: 65536, free_disk_mb: 1e6,
  gpus: [{ name: "RTX 4070 Ti", vendor: "nvidia", vram_mb: 12282, unified: false }], comfy_paths: [],
};

test("remedies are computed renders that fit: shorter, then smaller, then free", () => {
  const job = { model_id: "local:minimax-h3/h3-int8",
                payload: { width: 1280, height: 704, duration_ms: 10_000, start_asset_id: "a" } };
  const rs = oomRemedies(job, { kind: "vram", evidence: "x", node: null }, rtx4070);
  const shorter = rs.find((r) => r.id === "shorter")!;
  assert.ok(shorter && shorter.action?.kind === "shorter" && shorter.action.durationMs < 10_000);
  assert.ok(rs.some((r) => r.id === "free"));
  assert.ok(!rs.some((r) => r.id === "apps"), "a VRAM failure is not told to close apps");
});

test("a RAM failure is told that closing apps or a lighter rung helps, not a smaller render", () => {
  const job = { model_id: "local:minimax-h3/h3-int8-studio",
                payload: { width: 864, height: 480, duration_ms: 4000 } };
  const rs = oomRemedies(job, { kind: "ram", evidence: "MemoryError", node: null }, rtx4070);
  assert.ok(rs.some((r) => r.id === "apps"));
  assert.ok(!rs.some((r) => r.id === "shorter" || r.id === "free"));
  const rung = rs.find((r) => r.id === "rung");
  assert.ok(rung, "the pruned rung needs less RAM and is on offer");
  assert.equal(rung!.action?.kind === "rung" && rung!.action.modelId, "local:minimax-h3/h3-int8");
});

test("a rung that is not downloaded is not offered when the installed set is known", () => {
  const job = { model_id: "local:minimax-h3/h3-int8-studio", payload: { width: 864, height: 480, duration_ms: 4000 } };
  const rs = oomRemedies(job, { kind: "ram", evidence: "MemoryError", node: null }, rtx4070,
                         new Set(["unrelated.safetensors"]));
  assert.ok(!rs.some((r) => r.id === "rung"));
});

test("on a Mac the lighter rung offered is one its GPU can run — never fp8 or int8", () => {
  // Klein 4B's fp8 build is the obvious "lighter" answer to a bf16 failure —
  // and on Apple silicon it is a second failure, not a remedy: MPS cannot cast
  // fp8 (`engineCatalog.hostBlocker`). The same failure on a card offers it.
  const mac36: HardwareProfile = {
    os: "Darwin", arch: "aarch64", cpu: "Apple M3 Pro", cores: 12, ram_mb: 36_864, free_disk_mb: 1e6,
    gpus: [{ name: "Apple M3 Pro", vendor: "apple", vram_mb: 36_864, unified: true }], comfy_paths: [],
  };
  const job = { model_id: "local:flux2-klein-4b/klein4b-bf16", payload: { width: 1024, height: 1024 } };
  const onMac = oomRemedies(job, { kind: "vram", evidence: "x", node: null }, mac36)
    .find((r) => r.id === "rung");
  assert.equal(onMac?.action?.kind === "rung" && onMac.action.modelId, "local:flux2-klein-4b/klein4b-q5");
  const onCard = oomRemedies(job, { kind: "vram", evidence: "x", node: null }, rtx4070)
    .find((r) => r.id === "rung");
  assert.equal(onCard?.action?.kind === "rung" && onCard.action.modelId, "local:flux2-klein-4b/klein4b-fp8");
});

test("a stored 'engine vanished' message re-reads as killed, not as a bare out-of-memory", () => {
  const stored = failureMessage("", classifyFailure({ log: "", engineGone: true }));
  assert.equal(classifyFailure({ message: stored })?.kind, "killed");
});

test("smaller sizes keep the aspect on a 32-pixel grid", () => {
  assert.deepEqual(smallerSizes(1280, 704)[0], { width: 960, height: 544 });
  assert.ok(smallerSizes(1280, 704).every((s) => s.width % 32 === 0 && s.height % 32 === 0));
});
