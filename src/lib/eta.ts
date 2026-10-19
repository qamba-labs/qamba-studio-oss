// Loading the render history the ETA learns from. The arithmetic is in
// `etaModel.ts` (pure, tested); this file is the part that touches Supabase.
//
// The pod's history is `job_timings`, filtered to the kinds an ETA is asked
// about and to rows that carry a size — a row with no size is a row the model
// cannot use, and until 2026-09-25 that was every master pass. The desktop's
// history is this machine's own (`localTimings.ts`), because a pod's pace says
// nothing about a laptop's.
import { supabase } from "./supabase";
import {
  estimateBatch, estimateRender, fmtEta, type EtaQuery, type TimingRow,
} from "./etaModel.ts";

export type { EtaEstimate, EtaQuery, TimingRow } from "./etaModel.ts";
export { estimateBatch, estimateRender, fmtEstimate, fmtEta, fmtRemaining, finishClock } from "./etaModel.ts";

/** @deprecated the old shape; kept so a caller mid-migration still compiles. */
export type TimingSample = TimingRow;

const KINDS = ["master_pass", "clip_gen", "video_edit", "patch_flf"];
const FACT_COLS = "kind,model_id,mode,width,height,frames,steps,mp_frames,cold_load,"
  + "wall_seconds,load_seconds,active_seconds,facts_source";
// Before migration 20260925120000 is applied the fact columns do not exist,
// and PostgREST refuses a select naming one — so the legacy set is the
// fallback rather than a failed ETA.
const LEGACY_COLS = "kind,model_id,width,height,frames,steps,cold_load,wall_seconds,load_seconds";
const TTL_MS = 5 * 60_000;

let cache: { rows: TimingRow[]; at: number } | null = null;
let inflight: Promise<TimingRow[]> | null = null;

/** Recent sized video timings, newest first. Recent on purpose: a pace moves
 *  with every engine and driver upgrade, and the 1000-row response cap makes
 *  "all of it" a lie anyway — this never needs a count, only a median. */
export async function loadTimings(limit = 1000): Promise<TimingRow[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.rows;
  if (inflight) return inflight;
  const query = (cols: string) => supabase
    .from("job_timings")
    .select(cols)
    .in("kind", KINDS)
    .not("width", "is", null)
    .order("created_at", { ascending: false })
    .limit(Math.min(limit, 1000));
  inflight = (async () => {
    let { data, error } = await query(FACT_COLS);
    if (error) ({ data, error } = await query(LEGACY_COLS));
    if (error) throw error;
    const rows = (data ?? []) as unknown as TimingRow[];
    cache = { rows, at: Date.now() };
    return rows;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

export function invalidateTimings() {
  cache = null;
}

/** @deprecated use `estimateRender`, which also says how sure it is. */
export function estimateSeconds(
  all: TimingRow[],
  j: { modelId: string; width: number; height: number; frames: number; steps?: number; coldLoad?: boolean; kind?: string },
): number | null {
  return estimateRender(all, { kind: j.kind ?? "master_pass", ...j }).seconds;
}

/** @deprecated use `estimateBatch`. */
export function estimateBatchSeconds(all: TimingRow[], jobs: EtaQuery[]): number | null {
  return estimateBatch(all, jobs).seconds;
}

