// What each block of an episode render is doing, read off the three tables the
// browser can see: `generation_blocks`, the block jobs in `jobs`, and the
// block's active take. Pure, so `episodeRender.test.ts` can pin it.
//
// The block's own `status` is not enough on its own. `launch_render` sets a
// block `queued` when it writes the master pass, the worker sets it
// `generating`/`generated`/`failed`, and a cancel never touches it at all — a
// canceled master pass leaves the block reading `queued` forever. So the JOB
// decides while there is one, and the block's status only fills in where no
// job names the block (a board planned and never rendered).

import type { GenerationBlock, Job } from "./db/types";
import { displayBlockStatus } from "./staleBlocks.ts";

/** The job kinds that render a block's picture. A retake is a `master_pass`
 *  too; `patch_flf` re-renders a segment of one. */
export const BLOCK_RENDER_KINDS = ["master_pass", "patch_flf"] as const;

export type BlockRenderState = "planned" | "queued" | "running" | "done" | "failed" | "canceled";

export interface BlockRenderRow {
  block: GenerationBlock;
  state: BlockRenderState;
  /** the newest render job naming this block, if any */
  job: Job | null;
  /** 0-100 while running */
  pct: number;
  /** what went wrong, for a failed block */
  error: string | null;
  /** the job can be canceled from here (queued or running, not already asked) */
  cancellable: boolean;
}

export interface RenderSummary {
  total: number;
  done: number;
  running: number;
  queued: number;
  failed: number;
  /** anything still to happen (queued or running) */
  active: boolean;
}

/** The block a render job is about. */
export function jobBlockId(j: Pick<Job, "payload">): string | null {
  const id = (j.payload as { block_id?: unknown } | null)?.block_id;
  return typeof id === "string" ? id : null;
}

function newest(a: Job, b: Job): Job {
  return (a.created_at ?? "") >= (b.created_at ?? "") ? a : b;
}

export function blockRenderRows(blocks: GenerationBlock[], jobs: Job[]): BlockRenderRow[] {
  const byBlock = new Map<string, Job>();
  for (const j of jobs) {
    if (!(BLOCK_RENDER_KINDS as readonly string[]).includes(j.kind)) continue;
    const id = jobBlockId(j);
    if (!id) continue;
    const prev = byBlock.get(id);
    byBlock.set(id, prev ? newest(prev, j) : j);
  }
  return [...blocks].sort((a, b) => a.idx - b.idx).map((block) => {
    const job = byBlock.get(block.id) ?? null;
    const hasTake = !!block.active_take_id;
    let state: BlockRenderState;
    let error: string | null = null;
    if (job?.status === "running") state = "running";
    else if (job?.status === "queued") state = "queued";
    else if (job?.status === "error") {
      // A failed RETAKE of a block that already has a take: the take still
      // plays, so the block reads done and the failure is said beside it.
      state = hasTake ? "done" : "failed";
      error = job.error_msg ?? "The render failed.";
    } else if (job?.status === "canceled") state = hasTake ? "done" : "canceled";
    else if (job?.status === "done") state = hasTake ? "done" : "failed";
    else {
      const shown = displayBlockStatus(block.status, hasTake);
      state = shown === "generated" ? "done"
        : shown === "failed" ? "failed"
        : shown === "generating" ? "running"
        : shown === "queued" ? "queued" : "planned";
    }
    if (state === "failed" && !error) error = job?.error_msg ?? null;
    const pct = state === "running" ? Math.round((job?.progress ?? 0) * 100) : state === "done" ? 100 : 0;
    const cancellable = !!job && (job.status === "queued" || job.status === "running") && !job.cancel_requested;
    return { block, state, job, pct, error, cancellable };
  });
}

export function renderSummary(rows: BlockRenderRow[]): RenderSummary {
  const n = (s: BlockRenderState) => rows.filter((r) => r.state === s).length;
  const running = n("running");
  const queued = n("queued");
  return { total: rows.length, done: n("done"), running, queued, failed: n("failed"),
           active: running + queued > 0 };
}

/** "Rendering · 3 of 13 done · 2 running" — the one-line form the Chat and
 *  Edit strips show. */
export function summaryLine(s: RenderSummary): string {
  const parts = [`${s.done} of ${s.total} done`];
  if (s.running) parts.push(`${s.running} rendering`);
  if (s.queued) parts.push(`${s.queued} waiting`);
  if (s.failed) parts.push(`${s.failed} failed`);
  return parts.join(" · ");
}

/** A scene as the Render page heads a group with it. */
export interface RenderScene { id: string; idx: number; slug: string | null }

export interface RenderSceneGroup {
  /** null for blocks whose beats name no scene this board has */
  scene: RenderScene | null;
  rows: BlockRenderRow[];
}

/** The render's rows under the scene each block belongs to. A block may span
 *  two scenes of one location (only a location cut ends a block), so it goes
 *  under the scene of its FIRST beat, which is where it starts. Groups follow
 *  block order and a run of blocks in one scene is one group; a scene the plan
 *  returns to later starts a group of its own rather than pulling a later
 *  block out of order. */
export function groupRowsByScene(rows: BlockRenderRow[], beatScene: Map<string, string>,
                                 scenes: RenderScene[]): RenderSceneGroup[] {
  const byId = new Map(scenes.map((s) => [s.id, s]));
  const out: RenderSceneGroup[] = [];
  for (const r of rows) {
    const first = (r.block.beat_ids ?? []).find((b) => beatScene.has(b));
    const scene = first ? byId.get(beatScene.get(first)!) ?? null : null;
    const last = out[out.length - 1];
    if (last && (last.scene?.id ?? null) === (scene?.id ?? null)) last.rows.push(r);
    else out.push({ scene, rows: [r] });
  }
  return out;
}
