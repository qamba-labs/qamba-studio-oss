// Why a local render failed, when the answer is memory — and ONLY when there
// is evidence it was.
//
// A desktop render failure used to be one fixed sentence: "the graph errored —
// see the ComfyUI log". ComfyUI had already said which node failed and how
// (its history's `execution_error`, which the pod has read since the video_edit
// OOMs of 2026-08-23); the desktop threw it away. Now the error is read, and a
// memory failure is classified so the remedies can be computed rather than
// guessed. PURE — `node --test` pins every pattern against the real strings.
//
// Four kinds, and the wording keeps them apart because the fixes differ:
//   vram    the GPU's caching allocator refused (torch.OutOfMemoryError,
//           "Allocation on device", "CUDA out of memory", MPS's own) — a
//           smaller render or a lighter rung fixes it;
//   driver  an out-of-memory with no allocator behind it ("CUDA error: out of
//           memory", a bare "out of memory") — the source is unknown, and the
//           sentence says so;
//   ram     SYSTEM memory (DefaultCPUAllocator, MemoryError, bad_alloc) — a
//           bigger graphics card does not fix it; closing apps or a rung that
//           streams less does;
//   killed  the engine process vanished mid-render with no error of its own.
//           That is what the OS's OOM killer looks like from outside, but it
//           is not proof, so the sentence says "most likely" and nothing more.
// Anything else is null: an ordinary failure is not a memory failure, and a
// remedy offered on a guess is the kind of confident wrong answer this file
// exists to stop.

export type FailureKind = "vram" | "driver" | "ram" | "killed";

export interface FailureClass {
  kind: FailureKind;
  /** The line that says so, as the engine wrote it. */
  evidence: string;
  /** The node that failed, when ComfyUI named it ("SamplerCustomAdvanced #13"). */
  node: string | null;
}

const DRIVER = /CUDA error:\s*out of memory/i;
const VRAM = /torch\.(cuda\.)?OutOfMemoryError|\bOutOfMemoryError\b|CUDA out of memory|Allocation on device|MPS backend out of memory|HIP out of memory|out of memory on device|CUBLAS_STATUS_ALLOC_FAILED|CUDNN_STATUS_ALLOC_FAILED|not enough GPU video memory/i;
const RAM = /DefaultCPUAllocator[^\n]*(?:allocate|not enough memory)|\bMemoryError\b|std::bad_alloc|Cannot allocate memory|Unable to allocate [\d.]+ ?[KMGT]i?B/i;
const BARE = /\bout of memory\b/i;
const KILLED_EVIDENCE = "the engine exited mid-render without an error of its own";
const KILLED = /exited mid-render without an error of its own/i;

function lineOf(text: string, re: RegExp): string | null {
  for (const line of text.split(/\r?\n/)) {
    if (re.test(line)) return line.trim().slice(0, 200);
  }
  return null;
}

/** The failing node, from the "NodeType #id: …" head ComfyUI's error carries. */
export function nodeOf(message: string): string | null {
  // Anywhere in the line: a stored error carries a title in front of it.
  const withId = message.match(/\b([A-Za-z][\w.]* #\d+):/);
  if (withId) return withId[1];
  const m = message.match(/^\s*([A-Za-z][\w.]*):/);
  return m && !/Error$/.test(m[1]) ? m[1] : null;
}

export function classifyFailure(i: {
  message?: string | null; log?: string | null; engineGone?: boolean;
}): FailureClass | null {
  const message = i.message ?? "";
  const log = i.log ?? "";
  const node = nodeOf(message);
  // A message this module already wrote for a vanished engine: re-reading it
  // must not demote it to "source unknown" on its own "out of memory".
  if (KILLED.test(message)) return { kind: "killed", evidence: KILLED_EVIDENCE, node: null };
  // The message first (it is ComfyUI's own exception for THIS prompt), then
  // the log tail (which can hold the traceback when the message is generic).
  for (const text of [message, log]) {
    if (!text) continue;
    // RAM before VRAM: "DefaultCPUAllocator: not enough memory" also reads as
    // a generic allocation failure, and it is the one a bigger GPU does not fix.
    const ram = lineOf(text, RAM);
    if (ram) return { kind: "ram", evidence: ram, node };
    const driver = lineOf(text, DRIVER);
    if (driver) return { kind: "driver", evidence: driver, node };
    const vram = lineOf(text, VRAM);
    if (vram) return { kind: "vram", evidence: vram, node };
    const bare = lineOf(text, BARE);
    if (bare) return { kind: "driver", evidence: bare, node };
  }
  if (i.engineGone && !/Traceback/.test(log)) {
    return { kind: "killed", evidence: KILLED_EVIDENCE, node: null };
  }
  return null;
}

/** What to call it, in front of the engine's own words. */
export function failureTitle(k: FailureKind): string {
  switch (k) {
    case "vram": return "Out of graphics memory";
    case "driver": return "Out of memory (the driver did not say where)";
    case "ram": return "Out of system memory";
    case "killed": return "The engine stopped mid-render — most likely out of memory";
  }
}

/** The error a failed local render records: the title, then the evidence. A
 *  classified failure keeps the engine's own words so the queue row, the
 *  remedies and a person reading the log all see the same line. */
export function failureMessage(raw: string, cls: FailureClass | null): string {
  if (!cls) return raw;
  const detail = cls.kind === "killed" ? cls.evidence : raw || cls.evidence;
  return `${failureTitle(cls.kind)} — ${detail}`;
}

/** The engine's `execution_error`, as one line: "Node #id: Type: message".
 *  The twin of worker/comfy.py's `_error_detail`, for the same reason: the
 *  status stream OPENS with bookkeeping, so the error has to be found, not
 *  dumped. */
export function executionErrorText(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (const m of messages) {
    if (!Array.isArray(m) || m[0] !== "execution_error" || typeof m[1] !== "object" || !m[1]) continue;
    const d = m[1] as Record<string, unknown>;
    let head = String(d.node_type ?? "node");
    if (d.node_id != null && d.node_id !== "") head += ` #${d.node_id}`;
    const exc = [d.exception_type, d.exception_message].filter((x) => x != null && x !== "")
      .map(String).join(": ");
    return (exc ? `${head}: ${exc}` : head).slice(0, 400);
  }
  return null;
}
