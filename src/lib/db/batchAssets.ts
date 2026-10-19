// Every finished output of one local batch, for the library's Compare
// (COSTU-23). The grid holds one PAGE of one FILTER, so a comparison built
// from it can silently miss outputs; this reads the batch's whole membership.
//
// Supported on BOTH planes: plain `eq` / `is` / `order` / `range` over the
// project's rows, then the batch tag is read in JS. A jsonb `contains` or a
// `meta->batch->>id` path is deliberately avoided — the local plane's query
// reader supports neither (contains is array-only, paths split on one `->>`).
// Bounded to ONE project (the batch's own) and to the caller's RLS scope on
// the cloud; paged past PostgREST's 1000-row cap.
import { pageThrough } from "./paging.ts";
import { outputContext, type OutputAsset } from "../batchGen.ts";

/** How many of a project's live assets are scanned for one batch. A batch is a
 *  handful of outputs; this only bounds a pathological project. */
export const BATCH_SCAN_MAX = 5000;

type From = (table: string) => any;

/** Keep only `batchId`'s outputs. Pure; exported for tests. */
export function batchMembers<T extends OutputAsset>(rows: readonly T[], batchId: string): T[] {
  return rows.filter((r) => outputContext(r).batchId === batchId);
}

/** Only what Compare reads (BatchCompare + assetUrl): not `select("*")`. */
export const BATCH_COLUMNS = "id,kind,b2_key,created_at,meta,project_id";

export interface BatchLookup<T> {
  members: T[];
  /** The scan hit BATCH_SCAN_MAX, so outputs may be missing. Surfaces must
   *  say so rather than show a short comparison as if it were whole. */
  truncated: boolean;
}

export async function loadBatchMembers<T extends OutputAsset = OutputAsset>(
  batchId: string,
  projectId: string | null,
  // Injected rather than imported: the supabase client cannot load under
  // `node --test`. Callers pass `(t) => supabase.from(t)` (plane-routed).
  from: From,
): Promise<BatchLookup<T>> {
  // Membership is `meta.batch.id` and nothing else: a paused batch resumed a
  // day later is still one batch, so no time window is applied.
  const rows = await pageThrough<T>(() => {
    let q = from("assets").select(BATCH_COLUMNS).is("deleted_at", null);
    q = projectId ? q.eq("project_id", projectId) : q.is("project_id", null);
    return q.order("created_at", { ascending: false });
  }, BATCH_SCAN_MAX);
  return { members: batchMembers(rows, batchId), truncated: rows.length >= BATCH_SCAN_MAX };
}
