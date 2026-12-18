/**
 * 3D blocking for a scene, end to end: ask the worker to lay the scene out (`blocking_layout`,
 * worker/layout3d.py, written onto `scenes.meta.layout3d`), render one frame per shot HERE in the
 * page (`blocking3d/render.ts`), and record each frame on its beat as `beats.meta.blocking`.
 *
 * A panel drawn afterwards stages that frame as its first reference (panels.ts -> the worker's
 * images._blocking_for), which is what makes the panel follow the planned camera and placement.
 *
 * Rendering happens in the browser because the renderer is WebGL: the pipeline's
 * Python has no display, and the frame costs about 50 ms here. A frame is an ordinary
 * registered image (invariant #2), tagged `blocking`, so it works on a local project as well.
 */
import { enqueueJob, USER_PRIORITY } from "./db/jobs";
import { registerAsset, trashAssets } from "./db/assets";
import { supabase } from "./supabase";
import { uploadMedia } from "./upload";
import { shotFor } from "./blocking3d/layout";
import { colorKeySentence } from "./blocking3d/palette";
import { sceneLayout } from "./blocking3d/state";
import { beatBlocking } from "./panelSpec";

export { blockingState, sceneLayout } from "./blocking3d/state";
import type { Beat, Job, Scene } from "./db/types";

/** The model the layout stage runs on unless the caller names one. Measured on scene 1 of the test
 *  project: twelve shots, every subject and set piece resolved, ~$0.12 and ~80 s. GPT-6.1 Terra was a
 *  fifth of the price with looser camera subjects (points in the air, ids it never built). */
export const LAYOUT_BACKEND = { backend: "claude-api", llm_model: "claude-sonnet-5-5" } as const;

/** Queue the layout model call for some scenes. One job, one call per scene. */
export async function queueSceneLayout(opts: {
  projectId: string; episodeId?: string | null; sceneIds: string[]; label?: string;
}): Promise<Job> {
  return enqueueJob({
    kind: "llm_task", lane: "llm", priority: USER_PRIORITY,
    project_id: opts.projectId, episode_id: opts.episodeId ?? undefined,
    model_id: LAYOUT_BACKEND.backend,
    payload: {
      task: "blocking_layout", scene_ids: opts.sceneIds, ...LAYOUT_BACKEND,
      label: opts.label ?? `3D blocking · ${opts.sceneIds.length} scene${opts.sceneIds.length === 1 ? "" : "s"}`,
    },
  });
}

export interface RenderProgress { done: number; total: number }

/**
 * Render a scene's blocking frames from its stored layout and record each on its beat.
 * Beats are taken in the scene's order and matched to shots by id (falling back to position), the
 * way the layout stage numbered them. A frame it replaces goes to the bin, not to nowhere.
 */
export async function renderSceneBlocking(scene: Scene, beats: Beat[], opts: {
  projectId: string; onProgress?: (p: RenderProgress) => void; signal?: { cancelled: boolean };
}): Promise<{ rendered: number; skipped: number }> {
  const layout = sceneLayout(scene);
  if (!layout) throw new Error("This scene has no 3D layout yet.");
  const ordered = [...beats].sort((a, b) => a.idx - b.idx);
  const { BlockingRenderer } = await import("./blocking3d/render");
  const r = await new BlockingRenderer({ width: 1280, height: 720 }).init();
  let rendered = 0, skipped = 0;
  const replaced: string[] = [];
  try {
    for (let i = 0; i < ordered.length; i++) {
      if (opts.signal?.cancelled) break;
      const beat = ordered[i];
      const shot = shotFor(layout, beat.id, i + 1);
      if (!shot) { skipped++; continue; }
      const blob = await r.render(layout, shot.shot, { type: "image/jpeg", quality: 0.9 });
      const key = `stills/blocking/${beat.id}_${Date.now().toString(36)}.jpg`;
      await uploadMedia(new File([blob], key.split("/").pop()!, { type: "image/jpeg" }), key);
      const asset = await registerAsset({
        b2_key: key, kind: "image", project_id: opts.projectId, content_type: "image/jpeg",
        bytes: blob.size, width: 1280, height: 720, origin: "generated", tags: ["blocking"],
        meta: { blocking: { scene_id: scene.id, beat_id: beat.id, shot: shot.shot, layout_at: layout.at ?? null } },
      });
      // Read-modify-write on the freshest meta: a panel landing on this beat writes the same column.
      const { data: fresh, error } = await supabase.from("beats").select("meta").eq("id", beat.id).single();
      if (error) throw error;
      const meta = ((fresh as { meta?: Record<string, unknown> } | null)?.meta ?? {}) as Record<string, unknown>;
      const prev = beatBlocking({ meta });
      const { error: upErr } = await supabase.from("beats").update({
        meta: { ...meta, blocking: {
          asset_id: asset.id, key: colorKeySentence(layout, shot.shot, r.lastVisible),
          people: r.lastVisible,
          at: new Date().toISOString(), ...(layout.at ? { layout_at: layout.at } : {}),
        } },
      }).eq("id", beat.id);
      if (upErr) throw upErr;
      if (prev && prev.asset_id !== asset.id) replaced.push(prev.asset_id);
      rendered++;
      opts.onProgress?.({ done: rendered + skipped, total: ordered.length });
    }
  } finally {
    r.dispose();
  }
  if (replaced.length) await trashAssets(replaced).catch(() => {});
  return { rendered, skipped };
}
