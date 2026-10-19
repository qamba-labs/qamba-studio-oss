// This machine's own render history, for the desktop's ETA.
//
// The pod's `job_timings` says nothing useful about a laptop — the two are
// 10-50x apart — and the desktop cannot write that table anyway (it is the
// worker's, service-key only). So a local render records its own row HERE,
// keyed by a digest of the hardware, and the estimator is handed only rows
// from the machine that is asking. A different GPU (an eGPU, a new laptop
// restoring the same profile) starts calibrating again rather than inheriting
// a pace it will not keep.
//
// Browser storage, deliberately: it is a per-machine convenience, it may come
// back empty (cleared site data), and every read and write is guarded — an
// empty history is "calibrating", never an error.
import type { HardwareProfile } from "./desktop.ts";
import type { TimingRow } from "./etaModel.ts";

const KEY = "qamba.timings.v1";
/** Newest kept. A pace drifts with drivers and engine upgrades; a few hundred
 *  renders is plenty for a median and bounds what localStorage holds. */
export const KEEP = 300;

export interface LocalTimingRow extends TimingRow {
  hw: string;
  at: number;
}

/** A stable fingerprint of what decides a render's pace: the GPU, its memory
 *  to 0.5 GB, whether that memory is shared, and system RAM in 8 GB buckets
 *  (a RAM change moves offloading, which moves pace). Not the CPU model — the
 *  GPU does the sampling — and not free disk, which changes every download. */
export function hardwareDigest(hw: HardwareProfile | null | undefined): string {
  if (!hw) return "unknown";
  const g = hw.gpus?.[0];
  const gpu = g ? `${g.name}|${Math.round(g.vram_mb / 512) / 2}|${g.unified ? "u" : "d"}` : "cpu";
  return `${hw.os}|${hw.arch}|${gpu}|ram${Math.round(hw.ram_mb / 8192) * 8}`;
}

function read(): LocalTimingRow[] {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function write(rows: LocalTimingRow[]) {
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(rows.slice(-KEEP)));
  } catch { /* a full or blocked store costs the history, never the render */ }
}

export function recordLocalTiming(hw: HardwareProfile | null | undefined, row: TimingRow): void {
  if (!(row.wall_seconds > 0)) return;
  write([...read(), { ...row, hw: hardwareDigest(hw), at: Date.now() }]);
}

/** Rows this machine recorded, newest first. */
export function localTimingRows(hw: HardwareProfile | null | undefined): TimingRow[] {
  const d = hardwareDigest(hw);
  return read().filter((r) => r.hw === d).reverse();
}
