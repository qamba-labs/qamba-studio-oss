// An episode block drawn by Grok Imagine, instead of a local checkpoint.
//
// `launch_render` still plans the blocks — 15 seconds is as long as that API
// will make a clip — and stamps the model on the job. The bundled Python
// then refuses the row: its master pass builds a ComfyUI graph, and handing
// it a Grok id used to fall through to MiniMax H3. This runner takes the job
// first, sends the block's own shots and reference stills through the same
// xAI adapter the composer uses, and records the clip as the block's take.
import { grokDuration, grokVideoSupportsRefs } from "./grokMedia.ts";
import type { ByokResult, RunHooks } from "./byokRender.ts";
import type { JobIO } from "./jobIO.ts";
import type { Job } from "./db/types.ts";

export const GROK_VIDEO_1_5 = "grok-imagine-video-1.5";
export const GROK_VIDEO_LITE = "grok-imagine-video-1.5-lite";

export function isGrokVideoModel(id: string | null | undefined): boolean {
  return id === GROK_VIDEO_1_5 || id === GROK_VIDEO_LITE;
}

/** An episode block this machine draws through Grok, API or the local CLI. */
export function isGrokEpisodeModel(id: string | null | undefined): boolean {
  return isGrokVideoModel(id) || id === "grok-cli-video";
}

interface ShotBeat {
  id?: string;
  camera?: string | null;
  action?: string | null;
  dialogue?: { line?: string | null }[] | null;
}

/** The words the block was written in: each shot's camera, action and lines. */
export function grokBlockPrompt(beats: readonly ShotBeat[]): string {
  const shots = beats.map((b) => {
    const lines = (b.dialogue ?? [])
      .map((d) => (d?.line ?? "").trim())
      .filter(Boolean);
    return [b.camera, b.action, ...lines]
      .map((s) => (s ?? "").trim())
      .filter(Boolean)
      .join(". ");
  }).filter(Boolean);
  return shots.join("\n\n");
}

/** Picture refs from a block's plan, in order, voice clips left out. */
export function grokBlockRefs(
  plan: unknown, model: string,
): string[] {
  // The CLI row renders the same Imagine 1.5 model, which takes the references.
  if (model !== "grok-cli-video" && !grokVideoSupportsRefs(model)) return [];
  if (!Array.isArray(plan)) return [];
  const ids: string[] = [];
  for (const entry of plan) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { asset_id?: unknown; purpose?: unknown };
    if (row.purpose === "voice") continue;
    if (typeof row.asset_id !== "string" || !row.asset_id) continue;
    if (!ids.includes(row.asset_id)) ids.push(row.asset_id);
    if (ids.length >= 14) break;
  }
  return ids;
}

/** Content length of a planned block, clamped to what Imagine will accept. */
export function grokBlockSeconds(startMs: unknown, endMs: unknown): number {
  const start = typeof startMs === "number" ? startMs : 0;
  const end = typeof endMs === "number" ? endMs : 0;
  return grokDuration((end - start) / 1000);
}

interface BlockRow {
  id: string;
  storyboard_id?: string;
  beat_ids?: string[] | null;
  t_start_ms?: number | null;
  t_end_ms?: number | null;
  ref_plan?: unknown;
  params?: { width?: number; height?: number } | null;
}

/**
 * Draw one planned block on Grok and make that clip its take.
 *
 * The prompt is the shots as written. It is not the checkpoint compiler:
 * Grok does not take the locked dialogue bed or the chain frame, and the
 * clip it returns is the whole take.
 */
export async function runGrokMasterPass(
  job: Job, hooks: RunHooks = {}, io?: JobIO,
): Promise<ByokResult> {
  const modelId = job.model_id ?? "";
  if (!isGrokEpisodeModel(modelId)) {
    throw new Error(`${modelId || "this model"} is not a Grok video model`);
  }
  const payload = (job.payload ?? {}) as {
    block_id?: string;
    dims?: { w?: number; h?: number };
  };
  const blockId = payload.block_id;
  if (!blockId) throw new Error("this Grok block has no block id");
  const db = io ?? (await import("./jobIO.ts")).OPEN_PROJECT_IO;

  const loaded = await db.from("generation_blocks").select("*")
    .eq("id", blockId).maybeSingle();
  if (loaded.error) throw new Error(loaded.error.message);
  const block = loaded.data as BlockRow | null;
  if (!block) throw new Error("this block is not in the storyboard any more");

  const ids = block.beat_ids ?? [];
  let beats: ShotBeat[] = [];
  if (ids.length) {
    const got = await db.from("beats").select("id,camera,action,dialogue")
      .in("id", ids);
    if (got.error) throw new Error(got.error.message);
    const order = new Map(ids.map((id, i) => [id, i]));
    beats = ((got.data ?? []) as ShotBeat[])
      .slice()
      .sort((a, b) => (order.get(a.id ?? "") ?? 0) - (order.get(b.id ?? "") ?? 0));
  }
  const prompt = grokBlockPrompt(beats);
  if (!prompt) throw new Error("this block has no shot text to send to Grok");

  const refs = grokBlockRefs(block.ref_plan, modelId);
  const dims = payload.dims ?? {};
  const width = dims.w || block.params?.width;
  const height = dims.h || block.params?.height;
  // Both reach the network, and a static import of either makes the prompt
  // helpers untestable under node --test.
  const { runByokJob } = await import("./byokRender.ts");
  const res = await runByokJob({
    ...job,
    model_id: modelId,
    payload: {
      model_id: modelId,
      prompt,
      seconds: grokBlockSeconds(block.t_start_ms, block.t_end_ms),
      ...(width && height ? { width, height } : {}),
      ...(refs.length ? { ref_asset_ids: refs, mode: "r2v" } : { mode: "t2v" }),
      project_id: job.project_id,
    },
  }, hooks, db);
  const asset = res.assets[0];
  if (!asset) throw new Error("Grok returned no video");

  const taken = await db.from("block_takes").insert({
    block_id: blockId,
    job_id: job.id,
    asset_id: asset.id,
    kind: "master",
    state: "kept",
  }).select("id").single();
  if (taken.error || !taken.data) {
    throw new Error(taken.error?.message ?? "could not record the take");
  }
  const takeId = (taken.data as { id: string }).id;
  const marked = await db.from("generation_blocks").update({
    status: "generated",
    active_take_id: takeId,
  }).eq("id", blockId);
  if (marked.error) throw new Error(marked.error.message);

  if (block.storyboard_id) {
    const siblings = await db.from("generation_blocks")
      .select("id,status,active_take_id")
      .eq("storyboard_id", block.storyboard_id);
    if (siblings.error) throw new Error(siblings.error.message);
    const rows = (siblings.data ?? []) as {
      id: string; status?: string; active_take_id?: string | null;
    }[];
    const done = rows.every((s) =>
      s.id === blockId
      || !!s.active_take_id
      || s.status === "generated"
      || s.status === "stale");
    if (rows.length > 0 && done) {
      const queued = await db.from("jobs").insert({
        kind: "assemble_cut",
        status: "queued",
        lane: "local",
        priority: 25,
        project_id: job.project_id,
        episode_id: job.episode_id,
        payload: { storyboard_id: block.storyboard_id },
      });
      if (queued.error) throw new Error(queued.error.message);
    }
  }
  const { invalidateTables } = await import("../hooks/useLiveQuery.ts");
  invalidateTables(["generation_blocks", "block_takes", "jobs", "assets"]);
  return res;
}
