import { useMemo } from "react";
import { useLiveQuery } from "./useLiveQuery";
import { supabase } from "../lib/supabase";
import type { GenerationBlock, Job } from "../lib/db/types";
import {
  BLOCK_RENDER_KINDS, blockRenderRows, groupRowsByScene, renderSummary,
  type BlockRenderRow, type RenderScene, type RenderSceneGroup, type RenderSummary,
} from "../lib/episodeRender";

export interface EpisodeRender {
  storyboardId: string | null;
  rows: BlockRenderRow[];
  /** the same rows under the scene each block starts in */
  groups: RenderSceneGroup[];
  summary: RenderSummary;
  /** active take id -> its media key, for a done block's thumbnail */
  takeKeys: Map<string, string>;
  /** reference asset id -> its media key (and kind), for the refs under a block */
  refAssets: Map<string, { key: string; kind: string }>;
  loading: boolean;
  error: Error | null;
  reload: () => void;
}

interface Loaded {
  storyboardId: string | null;
  blocks: GenerationBlock[];
  jobs: Job[];
  takeKeys: Map<string, string>;
  scenes: RenderScene[];
  beatScene: Map<string, string>;
  refAssets: Map<string, { key: string; kind: string }>;
}

/** One episode's render, block by block: the storyboard's blocks, the newest
 *  render job naming each, and each active take's media. Shared by the guide's
 *  Render step and the progress strips Chat and Edit modes show, so the three
 *  cannot disagree about what is rendering.
 *
 *  `storyboardId` pins a board (the guide holds the one it queued); without it
 *  the episode's newest board is read, which is the one `launch_render`
 *  rendered. */
export function useEpisodeRender(episodeId: string | null | undefined,
                                 storyboardId?: string | null): EpisodeRender {
  const { data, loading, error, reload } = useLiveQuery<Loaded | null>(
    async () => {
      if (!episodeId) return null;
      let sbId = storyboardId ?? null;
      if (!sbId) {
        const { data: sb, error: e } = await supabase.from("storyboards").select("id")
          .eq("episode_id", episodeId)
          .order("version", { ascending: false })
          .order("created_at", { ascending: false }).limit(1);
        if (e) throw e;
        sbId = (sb as { id: string }[] | null)?.[0]?.id ?? null;
      }
      if (!sbId) {
        return { storyboardId: null, blocks: [], jobs: [], takeKeys: new Map(),
                 scenes: [], beatScene: new Map(), refAssets: new Map() };
      }
      const [b, j, sc] = await Promise.all([
        supabase.from("generation_blocks").select("*").eq("storyboard_id", sbId).order("idx"),
        supabase.from("jobs").select("*").eq("episode_id", episodeId)
          .in("kind", [...BLOCK_RENDER_KINDS])
          .order("created_at", { ascending: false }).limit(400),
        supabase.from("scenes").select("id,idx,slug").eq("storyboard_id", sbId).order("idx"),
      ]);
      if (b.error) throw b.error;
      if (j.error) throw j.error;
      if (sc.error) throw sc.error;
      const scenes = (sc.data ?? []) as RenderScene[];
      const beatScene = new Map<string, string>();
      if (scenes.length) {
        const { data: beats, error: be } = await supabase.from("beats").select("id,scene_id")
          .in("scene_id", scenes.map((s) => s.id));
        if (be) throw be;
        for (const bt of (beats ?? []) as { id: string; scene_id: string }[]) beatScene.set(bt.id, bt.scene_id);
      }
      const blocks = (b.data ?? []) as GenerationBlock[];
      const takeIds = blocks.map((x) => x.active_take_id).filter(Boolean) as string[];
      const takeKeys = new Map<string, string>();
      if (takeIds.length) {
        const { data: takes } = await supabase.from("block_takes")
          .select("id,assets(b2_key)").in("id", takeIds);
        for (const t of (takes ?? []) as unknown as { id: string; assets: { b2_key: string } | null }[]) {
          if (t.assets?.b2_key) takeKeys.set(t.id, t.assets.b2_key);
        }
      }
      // The pictures (and clips) each block was staged with: one query for
      // every block's ref plan.
      const refIds = [...new Set(blocks.flatMap((x) => (x.ref_plan ?? [])
        .map((r) => r.asset_id).filter((id) => id && id !== "prev_last_frame")))];
      const refAssets = new Map<string, { key: string; kind: string }>();
      if (refIds.length) {
        const { data: ra } = await supabase.from("assets").select("id,b2_key,kind").in("id", refIds);
        for (const a of (ra ?? []) as { id: string; b2_key: string; kind: string }[]) {
          refAssets.set(a.id, { key: a.b2_key, kind: a.kind });
        }
      }
      return { storyboardId: sbId, blocks, jobs: (j.data ?? []) as Job[], takeKeys, scenes, beatScene,
               refAssets };
    },
    ["generation_blocks", "block_takes", "jobs", "storyboards", "scenes", "beats"],
    [episodeId, storyboardId ?? null], 600,
  );
  const rows = useMemo(() => (data ? blockRenderRows(data.blocks, data.jobs) : []), [data]);
  const summary = useMemo(() => renderSummary(rows), [rows]);
  const groups = useMemo(
    () => (data ? groupRowsByScene(rows, data.beatScene, data.scenes) : []), [rows, data]);
  return {
    storyboardId: data?.storyboardId ?? null,
    rows, groups, summary, takeKeys: data?.takeKeys ?? new Map(),
    refAssets: data?.refAssets ?? new Map(),
    loading, error: error ?? null, reload,
  };
}
