// A video the user rendered by hand and dropped at the path the CLI prompt
// names (`manual/b8-take-1.mp4`, under the project in the folder or the
// bucket) is only bytes. Nothing writes the asset row or the take, so the
// block stays Planned and the timeline has nothing to lay on. Refresh is the
// read that notices the file and files it as that block's take.
//
// The name is the one `PromptRefsModal` prints: blockRef(idx) is 1-based, and
// the take number is how many takes the block already had, plus one. A scan
// accepts every take number, so a later paste still matches.

export const MANUAL_VIDEO = /^manual\/b(\d+)-take-(\d+)\.mp4$/;

export interface ManualHit {
  /** 0-based, the same number `generation_blocks.idx` stores. */
  blockIdx: number;
  take: number;
  key: string;
}

export function manualHits(keys: Iterable<string>): ManualHit[] {
  const seen = new Set<string>();
  const out: ManualHit[] = [];
  for (const key of keys) {
    if (seen.has(key)) continue;
    const m = MANUAL_VIDEO.exec(key);
    if (!m) continue;
    const n = Number(m[1]);
    const take = Number(m[2]);
    if (!Number.isInteger(n) || !Number.isInteger(take) || n < 1 || take < 1) continue;
    seen.add(key);
    out.push({ blockIdx: n - 1, take, key });
  }
  out.sort((a, b) => a.blockIdx - b.blockIdx || a.take - b.take);
  return out;
}

export interface PlanBlock {
  id: string;
  idx: number;
  active_take_id: string | null;
  t_start_ms: number;
  t_end_ms: number;
}

export interface KnownAsset {
  id: string;
  key: string;
  duration_ms: number | null;
}

export interface LinkedTake {
  id: string;
  blockId: string;
  key: string;
}

export type AdoptionStep =
  | { kind: "register"; blockId: string; key: string; durationMs: number | null }
  | { kind: "duration"; assetId: string; durationMs: number }
  | { kind: "take"; blockId: string; assetId: string; key: string; activate: boolean }
  | { kind: "activate"; blockId: string; takeId: string };

export interface AdoptionPlan {
  steps: AdoptionStep[];
  /** Files whose `bN` is not a block on this storyboard. */
  unmatched: number;
  /** Files already filed on their block, with nothing left to do. */
  already: number;
}

/** What to write so each landed file becomes a take.
 *
 *  The highest take number is the one that plays, and only when the block
 *  has no take yet — a kept take the editor already chose stays chosen.
 *  Two blocks sharing an idx is not a state the storyboard produces; the
 *  first row wins so a file is never attached twice. */
export function planManualAdoptions(
  blocks: PlanBlock[],
  hits: ManualHit[],
  assets: KnownAsset[],
  linked: LinkedTake[],
): AdoptionPlan {
  const byIdx = new Map<number, PlanBlock>();
  for (const b of blocks) if (!byIdx.has(b.idx)) byIdx.set(b.idx, b);

  const steps: AdoptionStep[] = [];
  let unmatched = 0;
  let already = 0;
  const hitsByBlock = new Map<string, ManualHit[]>();
  for (const hit of hits) {
    const block = byIdx.get(hit.blockIdx);
    if (!block) { unmatched += 1; continue; }
    const list = hitsByBlock.get(block.id);
    if (list) list.push(hit);
    else hitsByBlock.set(block.id, [hit]);
  }

  for (const [blockId, blockHits] of hitsByBlock) {
    const block = blocks.find((b) => b.id === blockId)!;
    const sorted = [...blockHits].sort((a, b) => a.take - b.take);
    const highest = sorted[sorted.length - 1];
    const span = Math.max(0, block.t_end_ms - block.t_start_ms);
    const durationMs = span > 0 ? span : null;
    for (const hit of sorted) {
      const asset = assets.find((a) => a.key === hit.key);
      const take = linked.find((t) => t.blockId === blockId && t.key === hit.key);
      const activate = !block.active_take_id && hit.key === highest.key;
      if (take) {
        if (activate && block.active_take_id !== take.id) {
          steps.push({ kind: "activate", blockId, takeId: take.id });
        } else {
          already += 1;
        }
        continue;
      }
      if (!asset) {
        steps.push({ kind: "register", blockId, key: hit.key, durationMs });
      } else if (durationMs != null && asset.duration_ms == null) {
        steps.push({ kind: "duration", assetId: asset.id, durationMs });
      }
      steps.push({
        kind: "take",
        blockId,
        assetId: asset?.id ?? "",
        key: hit.key,
        activate,
      });
    }
  }
  return { steps, unmatched, already };
}

export interface AdoptResult {
  scanned: boolean;
  pickedUp: number;
  unmatched: number;
  already: number;
}

export function refreshSummary(r: AdoptResult): { label: string; title: string } {
  if (!r.scanned) {
    return {
      label: "Can't read",
      title: "Could not read this project's media, so nothing was attached.",
    };
  }
  if (r.pickedUp === 1) {
    return {
      label: "1 ready",
      title: "Picked up 1 video and attached it to its block. A block that had no take now plays this one, and the timeline lays it on.",
    };
  }
  if (r.pickedUp > 1) {
    return {
      label: `${r.pickedUp} ready`,
      title: `Picked up ${r.pickedUp} videos and attached them to their blocks. A block that had no take now plays its video, and the timeline lays it on.`,
    };
  }
  if (r.already > 0) {
    return {
      label: "On block",
      title: "That video is already attached to its block.",
    };
  }
  if (r.unmatched > 0) {
    return {
      label: "No match",
      title: "A file named manual/bN-take-M.mp4 is there. N has to be a block number on this episode.",
    };
  }
  return {
    label: "None yet",
    title: "No video at manual/bN-take-M.mp4 yet. That is the path the CLI prompt names.",
  };
}

/** Rescan the folder and the bucket, then file any `manual/bN-take-M.mp4`
 *  that has landed and is not already a take. `episodeId` limits the scan to
 *  the storyboard the timeline is showing. */
export async function adoptManualVideos(
  projectId: string,
  episodeId: string | null,
): Promise<AdoptResult> {
  const { refreshMediaKeys, knownMediaKeys } = await import("./localPlane.ts");
  const scanned = await refreshMediaKeys(projectId);
  const keys = scanned ? knownMediaKeys(projectId) : null;
  if (!scanned || !keys) return { scanned: false, pickedUp: 0, unmatched: 0, already: 0 };

  const hits = manualHits(keys);
  if (!hits.length) return { scanned: true, pickedUp: 0, unmatched: 0, already: 0 };

  const { supabase } = await import("./supabase.ts");
  const blocks = await blocksFor(supabase, episodeId);
  if (!blocks) {
    return { scanned: true, pickedUp: 0, unmatched: hits.length, already: 0 };
  }

  const blockIds = blocks.map((b) => b.id);
  const { data: takeRows, error: takeErr } = blockIds.length
    ? await supabase.from("block_takes").select("id,block_id,asset_id").in("block_id", blockIds)
    : { data: [], error: null };
  if (takeErr) throw new Error(takeErr.message);
  const takes = (takeRows ?? []) as { id: string; block_id: string; asset_id: string }[];

  const { data: assetRows, error: assetErr } = await supabase
    .from("assets").select("id,b2_key,duration_ms").in("b2_key", hits.map((h) => h.key));
  if (assetErr) throw new Error(assetErr.message);
  const assetList = (assetRows ?? []) as { id: string; b2_key: string; duration_ms: number | null }[];
  const keyByAsset = new Map(assetList.map((a) => [a.id, a.b2_key]));

  const plan = planManualAdoptions(
    blocks,
    hits,
    assetList.map((a) => ({ id: a.id, key: a.b2_key, duration_ms: a.duration_ms })),
    takes.flatMap((t) => {
      const key = keyByAsset.get(t.asset_id);
      return key ? [{ id: t.id, blockId: t.block_id, key }] : [];
    }),
  );
  if (!plan.steps.length) {
    return { scanned: true, pickedUp: 0, unmatched: plan.unmatched, already: plan.already };
  }

  const { registerAsset } = await import("./db/assets.ts");
  const { addTakeToBlock } = await import("./db/director.ts");
  const made = new Map<string, string>();
  let pickedUp = 0;
  for (const step of plan.steps) {
    if (step.kind === "register") {
      const asset = await registerAsset({
        b2_key: step.key,
        kind: "video",
        project_id: projectId,
        content_type: "video/mp4",
        origin: "generated",
        ...(step.durationMs != null ? { duration_ms: step.durationMs } : {}),
        meta: { source: "manual-cli" },
        tags: ["manual"],
      });
      made.set(step.key, asset.id);
    } else if (step.kind === "duration") {
      const { error } = await supabase.from("assets")
        .update({ duration_ms: step.durationMs }).eq("id", step.assetId);
      if (error) throw new Error(error.message);
    } else if (step.kind === "take") {
      const assetId = step.assetId || made.get(step.key);
      if (!assetId) throw new Error(`no asset for ${step.key}`);
      await addTakeToBlock({ blockId: step.blockId, assetId, activate: step.activate });
      pickedUp += 1;
    } else {
      const kept = await supabase.from("block_takes").update({ state: "kept" }).eq("id", step.takeId);
      if (kept.error) throw new Error(kept.error.message);
      const marked = await supabase.from("generation_blocks").update({
        active_take_id: step.takeId,
        status: "generated",
      }).eq("id", step.blockId);
      if (marked.error) throw new Error(marked.error.message);
      pickedUp += 1;
    }
  }

  const { invalidateTables } = await import("../hooks/useLiveQuery.ts");
  invalidateTables(["generation_blocks", "block_takes", "assets"]);
  return { scanned: true, pickedUp, unmatched: plan.unmatched, already: plan.already };
}

async function blocksFor(
  supabase: {
    from: (t: string) => any;
  },
  episodeId: string | null,
): Promise<PlanBlock[] | null> {
  let rows: {
    id: string; idx: number; active_take_id: string | null;
    t_start_ms: number | null; t_end_ms: number | null;
  }[];
  if (episodeId) {
    const { storyboardsForEpisode } = await import("./db/director.ts");
    const board = (await storyboardsForEpisode(episodeId))[0];
    if (!board) return null;
    const { data, error } = await supabase.from("generation_blocks")
      .select("id,idx,active_take_id,t_start_ms,t_end_ms")
      .eq("storyboard_id", board.id);
    if (error) throw new Error(error.message);
    rows = data ?? [];
  } else {
    const { data, error } = await supabase.from("generation_blocks")
      .select("id,idx,active_take_id,t_start_ms,t_end_ms");
    if (error) throw new Error(error.message);
    rows = data ?? [];
  }
  return rows.map((b) => ({
    id: b.id,
    idx: b.idx,
    active_take_id: b.active_take_id,
    t_start_ms: b.t_start_ms ?? 0,
    t_end_ms: b.t_end_ms ?? 0,
  }));
}
