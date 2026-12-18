/** Where a scene's 3D blocking stands. Pure, so the storyboard's decisions are testable. */
import { normalizeLayout, type SceneLayout } from "./layout.ts";
import { beatBlocking } from "../panelSpec.ts";
import type { Beat, Scene } from "../db/types";

/** The scene's stored layout, or null when it has none (or none with shots). */
export function sceneLayout(scene: Pick<Scene, "meta">): (SceneLayout & { at?: string }) | null {
  const raw = (scene.meta as Record<string, unknown> | null | undefined)?.layout3d;
  if (!raw || typeof raw !== "object") return null;
  const l = normalizeLayout(raw);
  return l.shots.length ? { ...l, at: typeof (raw as { at?: unknown }).at === "string" ? (raw as { at: string }).at : undefined } : null;
}

/** Where a scene stands: no layout, a layout whose frames are missing or older than it, or done. */
export function blockingState(scene: Pick<Scene, "meta">, beats: Pick<Beat, "id" | "meta">[]):
  "none" | "frames_missing" | "stale" | "ready" {
  const l = sceneLayout(scene);
  if (!l) return "none";
  const frames = beats.map((b) => beatBlocking(b));
  if (frames.some((f) => !f)) return "frames_missing";
  if (l.at && frames.some((f) => f && f.layout_at !== l.at)) return "stale";
  return "ready";
}

