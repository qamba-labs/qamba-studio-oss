// What Edit mode reads about the episode's storyboard, in two live queries
// split by how often the rows move:
//
//  - the PLAN (scenes and beats): rewritten when somebody edits the
//    storyboard, which is rare, and the rows are text;
//  - the BLOCKS with their kept take and its media: these tick during a render
//    pass, so the query is throttled exactly as the old Shots rail's was
//    (see ContextPanel — the 2026-09-25 request storm is why).
//
// One hook, called once by TimelineView and handed down through context, so
// the left panel, the scene ribbon on the timeline and the inspector's Shot
// tab never each fetch the same storyboard.
import { createContext, useContext, useMemo } from "react";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { supabase } from "../../lib/supabase";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { chunkIds, shotAssetIds, shotTakePlan } from "../../lib/shotsRail";
import { loadRecentJobs } from "../../lib/db/jobs";
import type { Asset, Beat, BlockTake, GenerationBlock, Job, Scene } from "../../lib/db/types";

export type EditBlock = Pick<GenerationBlock,
  "id" | "storyboard_id" | "idx" | "status" | "t_start_ms" | "t_end_ms" | "mode"
  | "active_take_id" | "params" | "scene_ids" | "beat_ids">;
export type EditScene = Pick<Scene,
  "id" | "idx" | "slug" | "duration_ms" | "environment_id" | "cast_ids">;
export type EditBeat = Pick<Beat, "id" | "scene_id" | "idx" | "duration_ms" | "camera" | "action" | "dialogue" | "meta">;

const BLOCK_COLS = "id,storyboard_id,idx,status,t_start_ms,t_end_ms,mode,active_take_id,params,scene_ids,beat_ids";
const SCENE_COLS = "id,idx,slug,duration_ms,environment_id,cast_ids";
const BEAT_COLS = "id,scene_id,idx,duration_ms,camera,action,dialogue,meta";

async function selectIn<T>(table: string, column: string, ids: string[], cols = "*"): Promise<T[]> {
  if (!ids.length) return [];
  const res = await Promise.all(
    chunkIds(ids).map((chunk) => supabase.from(table).select(cols).in(column, chunk)));
  return res.flatMap((r) => ((r.data ?? []) as unknown as T[]));
}

async function latestStoryboard(episodeId: string): Promise<string | null> {
  const { data } = await supabase.from("storyboards").select("id")
    .eq("episode_id", episodeId).order("created_at", { ascending: false }).limit(1);
  return (data as { id: string }[] | null)?.[0]?.id ?? null;
}

export interface EditPlan {
  sbId: string | null;
  scenes: EditScene[];
  sceneById: Map<string, EditScene>;
  beatById: Map<string, EditBeat>;
}

export interface EditShots {
  blocks: EditBlock[];
  takeById: Map<string, BlockTake>;
  takeByBlockId: Map<string, BlockTake>;
  assetById: Map<string, Asset>;
}

async function loadPlan(episodeId: string): Promise<EditPlan> {
  const sbId = await latestStoryboard(episodeId);
  if (!sbId) return { sbId, scenes: [], sceneById: new Map(), beatById: new Map() };
  const { data } = await supabase.from("scenes").select(SCENE_COLS).eq("storyboard_id", sbId).order("idx");
  const scenes = (data ?? []) as unknown as EditScene[];
  const beats = await selectIn<EditBeat>("beats", "scene_id", scenes.map((s) => s.id), BEAT_COLS);
  return {
    sbId, scenes,
    sceneById: new Map(scenes.map((s) => [s.id, s])),
    beatById: new Map(beats.map((b) => [b.id, b])),
  };
}

async function loadBlocks(episodeId: string): Promise<EditShots> {
  const sbId = await latestStoryboard(episodeId);
  const blocks = sbId
    ? ((await supabase.from("generation_blocks").select(BLOCK_COLS)
        .eq("storyboard_id", sbId).order("idx")).data ?? []) as unknown as EditBlock[]
    : [];
  // Read at RUN time, as the Shots rail does: a closure would hold the clips
  // of whenever the loader was made.
  const clips = useTimelineStore.getState().clips;
  const plan = shotTakePlan(blocks);
  const [active, fallback] = await Promise.all([
    selectIn<BlockTake>("block_takes", "id", plan.takeIds),
    selectIn<BlockTake>("block_takes", "block_id", plan.fallbackBlockIds),
  ]);
  const takeById = new Map([...active, ...fallback].map((t) => [t.id, t]));
  const takeByBlockId = new Map(fallback.map((t) => [t.block_id, t]));
  const assets = await selectIn<Asset>("assets", "id",
    shotAssetIds(blocks, clips, takeById, takeByBlockId));
  return { blocks, takeById, takeByBlockId, assetById: new Map(assets.map((a) => [a.id, a])) };
}

export interface EditData {
  /** Recent jobs: the storyboard rows' running marks and the timeline's
   *  "Retake rendering 40%" overlay. A progress tick changes it, so it is
   *  throttled rather than dropped. */
  jobs: Job[];
  plan: EditPlan | null;
  shots: EditShots | null;
  shotsLoading: boolean;
  shotsError: Error | null;
  reloadShots: () => void;
}

export function useEditData(episodeId: string | null): EditData {
  const { data: plan } = useLiveQuery(
    () => (episodeId ? loadPlan(episodeId) : Promise.resolve(null)),
    ["scenes", "beats", "storyboards"], [episodeId], 400, 0, { minIntervalMs: 2000 });
  const { data: shots, loading, error, reload } = useLiveQuery(
    () => (episodeId ? loadBlocks(episodeId) : Promise.resolve(null)),
    ["generation_blocks", "block_takes", "storyboards"], [episodeId], 400, 0, { minIntervalMs: 2000 });
  const { data: jobs } = useLiveQuery(
    () => loadRecentJobs(60), ["jobs"], [episodeId], 400, 0, { minIntervalMs: 1500 });
  return useMemo(() => ({
    jobs: (jobs ?? []) as Job[],
    plan: plan ?? null, shots: shots ?? null,
    shotsLoading: loading, shotsError: (error as Error | null) ?? null, reloadShots: reload,
  }), [jobs, plan, shots, loading, error, reload]);
}

export const EditDataContext = createContext<EditData | null>(null);

/** The job rendering a block right now, if any — newest first. */
export function jobForBlock(jobs: Job[], blockId: string): Job | undefined {
  return jobs.find((j) => (j.payload as { block_id?: string })?.block_id === blockId
    && (j.status === "running" || j.status === "queued"));
}
export function useEditDataCtx(): EditData | null { return useContext(EditDataContext); }

/** "BORROWED_SKY" -> "Borrowed sky". A scene's slug is the planner's handle
 *  for it; on screen it is a title, and titles here are sentence case. */
export function sceneTitle(s: Pick<EditScene, "slug" | "idx"> | null | undefined): string {
  if (!s) return "Scene";
  const raw = (s.slug ?? "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return `Scene ${s.idx + 1}`;
  const lower = raw.toLowerCase();
  return lower[0].toUpperCase() + lower.slice(1);
}

/** The first sentence of a beat's action — what a shot row is called. */
export function beatTitle(b: Pick<EditBeat, "action"> | null | undefined): string | null {
  const t = (b?.action ?? "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  const m = t.match(/^(.+?[.!?])(\s|$)/);
  return (m ? m[1] : t).replace(/[.]$/, "");
}

/** m:ss for a scene or a length. */
export function fmtLen(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Split a camera line into chips: "close-up, low angle; slight shake" ->
 *  ["Close-up", "Low angle", "Slight shake"]. Deliberately dumb — a chip is a
 *  way to read the line at a glance, not a parse of it. */
export function cameraChips(camera: string | null | undefined): string[] {
  const parts = (camera ?? "").split(/[,;]|\band\b/).map((p) => p.trim()).filter(Boolean);
  return parts.slice(0, 5).map((p) => {
    const t = p.length > 28 ? p.slice(0, 27).trimEnd() + "…" : p;
    return t[0].toUpperCase() + t.slice(1);
  });
}
