// Which video model a SCENE renders on, chosen on the storyboard.
//
// The pick lives on the scene (`meta.video_model`, a catalog id; absent means
// the episode's own). The next launch plans that scene's blocks to the model's
// own pass length (worker/scene_models.py), so one episode can hold 14 s passes
// in one scene and a single 45 s pass in the next.
//
// Blocks already planned are moved now where that is honest: a block that also
// covers another scene would change that scene too, and one longer than the new
// model renders in a pass could only fail. Those keep their model until the
// next launch, and the caller says so.
import { blockLimits } from "../../director/video_capabilities.js";
import { modelKeyOf } from "../../director/model_keys.js";
import { MODEL_OF, type ModelBlock } from "./blockModel.ts";

const DEFAULT_CAP_MS = 15000;

type SceneLike = { id: string; meta?: Record<string, unknown> | null };
type RowLike = { id: string; display_name?: string | null; max_seconds?: number | null;
  provider?: string | null; fps?: number | null; frame_base?: number | null; frame_rem?: number | null };

export interface TimedBlock extends ModelBlock {
  t_start_ms: number;
  t_end_ms: number;
  beat_ids?: string[] | null;
}

/** The catalog id this scene names for itself, or null for the episode's. */
export function scenePick(scene: SceneLike): string | null {
  const v = scene.meta?.video_model;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function withScenePick(scene: SceneLike, id: string | null): Record<string, unknown> {
  const { video_model: _old, ...meta } = scene.meta ?? {};
  return id ? { ...meta, video_model: id } : meta;
}

/** The longest block one pass of this model renders, or null when nothing
 *  publishes a limit (the launch then refuses the model, by name). */
export function maxBlockMs(id: string | null | undefined, rows: RowLike[]): number | null {
  if (!id) return null;
  const row = rows.find((r) => r.id === id);
  return (row && blockLimits(row)?.block_max_ms) ?? null;
}

/** The longest pass of the model a planned block is ON (its `model_key`), for
 *  drawing how full it is. The studio's own H3 pass when nothing says. */
export function blockCapMs(block: { params?: Record<string, unknown> | null }, rows: RowLike[]): number {
  const key = MODEL_OF(block);
  return maxBlockMs(rows.find((r) => modelKeyOf(r.id) === key)?.id, rows)
    ?? DEFAULT_CAP_MS;
}

/** "blocks up to 14.2 s", where a block holds less than the length the row
 *  already states (the studio's own passes spend some of it warming up). */
export function blockLengthNote(id: string, rows: RowLike[]): string | null {
  const ms = maxBlockMs(id, rows);
  return ms && ms !== (rows.find((r) => r.id === id)?.max_seconds ?? 0) * 1000 ? `blocks up to ${Math.floor(ms / 100) / 10} s` : null;
}

export interface Restamp {
  patches: { id: string; params: Record<string, unknown> }[];
  /** Blocks left on their model until the next launch, and why. */
  waiting: { idx: number; why: "shared" | "long" }[];
}

/** What picking `id` for this scene writes onto the blocks it already has.
 *  `fromScene` is false when the scene goes back to the episode's model. */
export function restampScene(
  scene: SceneLike, blocks: TimedBlock[], id: string | null | undefined, rows: RowLike[], fromScene: boolean,
): Restamp {
  const out: Restamp = { patches: [], waiting: [] };
  const key = modelKeyOf(id);
  if (!id || !key) return out;
  const max = maxBlockMs(id, rows);
  for (const b of blocks) {
    if (!(b.scene_ids ?? []).includes(scene.id)) continue;
    if (b.beat_ids && !b.beat_ids.length) continue;      // a clip recipe names its own model
    const p = b.params ?? {};
    const { model_from: _from, ...rest } = p;
    const next = { ...rest, model_key: key, model_id: id, ...(fromScene ? { model_from: "scene" } : {}) };
    if (MODEL_OF(b) === key && p.model_id === id && (p.model_from === "scene") === fromScene) continue;
    if (MODEL_OF(b) !== key && b.scene_ids.length > 1) { out.waiting.push({ idx: b.idx, why: "shared" }); continue; }
    if (max && b.t_end_ms - b.t_start_ms > max) { out.waiting.push({ idx: b.idx, why: "long" }); continue; }
    out.patches.push({ id: b.id, params: next });
  }
  return out;
}

/** What to tell the person after a pick, in one or two sentences. */
export function pickReceipt(name: string, r: Restamp, planned: number, refOf: (idx: number) => string): string {
  if (!planned) return `This scene will be planned and rendered on ${name}.`;
  const moved = r.patches.length;
  const said = moved
    ? `${moved} block${moved === 1 ? "" : "s"} moved to ${name}. Retake the scene to render on it, or launch the render again to plan its blocks to this model's length.`
    : `This scene uses ${name} from the next launch.`;
  const list = (why: "shared" | "long") => r.waiting.filter((w) => w.why === why).map((w) => refOf(w.idx)).join(", ");
  const shared = list("shared"), long = list("long");
  return [said,
    shared && `${shared} also cover${shared.includes(",") ? "" : "s"} another scene and change${shared.includes(",") ? "" : "s"} at the next launch.`,
    long && `${long} ${long.includes(",") ? "are" : "is"} longer than one pass of ${name}; the next launch plans ${long.includes(",") ? "them" : "it"} again.`,
  ].filter(Boolean).join(" ");
}
