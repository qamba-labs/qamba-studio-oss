// Which checkpoint a scene's blocks render on, and what changing it has to
// write.
//
// THE PROJECT SETTING IS A DEFAULT FOR NEW WORK, NOT A LIVE OVERRIDE, and that
// is the whole reason this module exists. `_block_model(block, params)` reads
// `params.model_key` off the BLOCK and falls back to plain `minimax-h3`; the
// wizard's pick is copied onto every block by `handle_launch_render` ONCE, at
// plan time, so an episode cannot switch checkpoints shot to shot. Change
// `projects.settings.video_model` afterwards and nothing already planned
// moves — a scene retake renders on whatever its blocks were stamped with, and
// says nothing about the difference. Measured on this studio's own data: a
// project set to `h3-pdd-local` whose 22 blocks all carry `minimax-h3-turbo`,
// planned before the setting changed.
//
// So the answer is NOT to make the retake read the project setting — that
// would break the invariant on the one press most likely to be aimed at a
// single scene. It is to make what the blocks carry VISIBLE, and to let it be
// re-stamped deliberately, which is the shape `sceneFight.ts` already uses for
// the combat adapter one card over.
//
// TWO KEYS MOVE TOGETHER. `model_key` picks the checkpoint; `model_id` is the
// CATALOG id, which does not pick anything but is what `job_timings.model_id`
// and `cost_ledger` file the render under (and what `catalogIdOf` reads first,
// ahead of inverting the key). Writing one without the other renders on one
// model and books the time against another — the attribution bug the
// storyboard retake's hardcoded "h3-local" already caused once.

import { modelKeyOf } from "../../director/model_keys.js";

export interface ModelBlock {
  id: string;
  idx: number;
  scene_ids: string[];
  params: Record<string, unknown>;
}

/** `_block_model`'s fallback, verbatim: a block with no `model_key` renders on
 *  H3_MODEL, which is plain `minimax-h3` — NOT on the project's default and
 *  not on nothing. Two of the blocks on the board this was written against are
 *  in exactly that state, so a card that reported them as "the project model"
 *  would name a checkpoint they will not use. */
export const MODEL_OF = (b: { params?: Record<string, unknown> | null }): string =>
  (typeof b.params?.model_key === "string" && b.params.model_key) || "minimax-h3";

export interface SceneModelState {
  /** Blocks covering this scene. */
  total: number;
  /** What they render on: one entry per distinct model_map key, block indexes
   *  in `idx` order, biggest group first. */
  byKey: { key: string; idxs: number[] }[];
  /** The project default as a model_map key — undefined when it does not
   *  resolve to one (a desktop `local:` id has no key at all). */
  projectKey: string | undefined;
  /** The scene's own blocks disagree with each other. Legitimate — a block
   *  can be re-rendered on another checkpoint from PromptRefsModal — and worth
   *  saying, because the scene then has no single answer. */
  mixed: boolean;
  /** At least one block is on something other than the project default. Only
   *  ever true when `projectKey` resolved: "could not tell" must not read as
   *  "drifted". */
  drifted: boolean;
  /** Blocks that also cover another scene, with those scenes' ids. Re-stamping
   *  changes what they render there too — same reasoning as the fight toggle,
   *  and stronger here, since a block spanning two scenes must not render half
   *  on one checkpoint. */
  shared: { idx: number; otherSceneIds: string[] }[];
}

export function sceneModelState(
  scene: { id: string },
  blocks: ModelBlock[],
  projectKey: string | undefined,
): SceneModelState {
  const mine = blocks.filter((b) => (b.scene_ids ?? []).includes(scene.id));

  const groups = new Map<string, number[]>();
  for (const b of mine) {
    const k = MODEL_OF(b);
    const at = groups.get(k);
    if (at) at.push(b.idx);
    else groups.set(k, [b.idx]);
  }
  const byKey = [...groups.entries()]
    .map(([key, idxs]) => ({ key, idxs: [...idxs].sort((a, z) => a - z) }))
    // Biggest group first, then alphabetically — a stable order, so the card
    // does not reshuffle between renders of the same unchanged scene.
    .sort((a, z) => z.idxs.length - a.idxs.length || a.key.localeCompare(z.key));

  return {
    total: mine.length,
    byKey,
    projectKey,
    mixed: byKey.length > 1,
    drifted: !!projectKey && mine.length > 0 && byKey.some((g) => g.key !== projectKey),
    shared: mine
      .map((b) => ({
        idx: b.idx,
        otherSceneIds: (b.scene_ids ?? []).filter((s) => s !== scene.id),
      }))
      .filter((s) => s.otherSceneIds.length > 0),
  };
}

/** The writes one "use the project model" press makes: each block's FULL next
 *  params.
 *
 *  Read-modify-write per block for the reason `fightPatch` gives — `params` is
 *  one jsonb blob carrying the fight flag, the resolution, the review switch
 *  and the LoRA stack, and replacing it to set the model is how those vanish.
 *
 *  Blocks ALREADY on the key are skipped, so a press that changes nothing
 *  writes nothing and the receipt can say so rather than claiming a change.
 *  A block whose `model_id` is stale but whose `model_key` already matches IS
 *  rewritten: the pair has to agree or the render is filed under the wrong
 *  model. */
export function modelPatch(
  scene: { id: string },
  blocks: ModelBlock[],
  key: string,
  catalogId: string,
): { id: string; params: Record<string, unknown> }[] {
  return blocks
    .filter((b) => (b.scene_ids ?? []).includes(scene.id))
    .filter((b) => MODEL_OF(b) !== key || b.params?.model_id !== catalogId)
    .map((b) => ({
      id: b.id,
      params: { ...(b.params ?? {}), model_key: key, model_id: catalogId },
    }));
}

/** model_map key -> the catalog row's own display name.
 *
 *  Only so a card can say "Turbo" where the row says so, instead of printing
 *  `minimax-h3-turbo` at somebody. A key with no row is absent, and the caller
 *  falls back to the key itself — inventing a friendly name for a model the
 *  catalog has not loaded is worse than showing the real one. */
export function modelNameByKey(
  catalog: { id: string; display_name?: string | null; kind?: string }[] | null | undefined,
  keyOf: (id: string) => string | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of catalog ?? []) {
    if (row.kind && row.kind !== "video") continue;
    const key = keyOf(row.id);
    if (!key || !row.display_name) continue;
    if (!out.has(key)) out.set(key, row.display_name);
  }
  return out;
}

/* ── the scene editor's video picker ───────────────────────────────────── */
//
// It is the SAME grouped menu every other model picker uses (TieredModelMenu),
// because the user asked for exactly that — and it is honest about the one
// thing that makes this picker different: what it sets is a BLOCK's
// checkpoint, which `master_pass` resolves through model_map. A hosted row can
// render a one-off clip and cannot render a storyboard block (there is no
// hosted episode path), and a `local:` row is a composer recipe with no
// model_map key at all. Those rows stay listed, greyed, with the sentence.

type CatalogRowLike = {
  id: string;
  kind?: string | null;
  provider?: string | null;
  capabilities?: Record<string, unknown> | null;
};

/** Why a storyboard block cannot be stamped onto this catalog row — or null
 *  when it can. */
export function blockRenderRefusal(m: CatalogRowLike): string | null {
  if (m.kind && m.kind !== "video") return "not a video model";
  if (m.id.startsWith("local:")) {
    return "a one-off clip recipe — blocks render through the studio pipeline";
  }
  const byok = m.id.startsWith("byok:") || m.id.startsWith("byok-offer:")
    || !!(m.capabilities as { byok?: boolean } | null | undefined)?.byok;
  if (byok || m.provider !== "local" || !modelKeyOf(m.id)) {
    return "blocks render on studio checkpoints — use this for one-off clips";
  }
  return null;
}

export interface DesktopModelLike { key: string; kind?: string; ready: boolean; missing: string[] }

/**
 * A project ON THIS COMPUTER renders its blocks here, through the desktop
 * model map — so for it a studio row is "on this machine" when the map carries
 * its key with the weights down, blocked with the download as the fix when
 * they are not, and blocked outright when this build has no such entry. The
 * marks are the ones `tierOf` / `rowBlocked` already read. `null` (not asked,
 * or no desktop bridge) leaves every row as it is.
 */
export function markBlockRowsHere<T extends CatalogRowLike>(
  rows: T[],
  desktop: DesktopModelLike[] | null | undefined,
): T[] {
  if (!desktop) return rows;
  const byKey = new Map(desktop.filter((d) => (d.kind ?? "video") === "video").map((d) => [d.key, d]));
  return rows.map((m) => {
    if (blockRenderRefusal(m)) return m;
    const key = modelKeyOf(m.id);
    const d = key ? byKey.get(key) : undefined;
    const caps = { ...(m.capabilities ?? {}) };
    if (d?.ready) return { ...m, capabilities: { ...caps, desktop: "ready" } };
    if (d && d.missing.length) {
      const n = d.missing.length;
      return { ...m, capabilities: { ...caps, desktop: "blocked", desktopFix: "models",
        desktopWhy: `download its weights in the engine window — ${n} file${n === 1 ? "" : "s"} missing` } };
    }
    return { ...m, capabilities: { ...caps, desktop: "blocked",
      desktopWhy: "this build can't render it on this machine" } };
  });
}

/** The catalog id a group of blocks is on, for the picker's selected row. The
 *  exception table is not invertible by string surgery, so this is a lookup. */
export function catalogIdForKey(
  rows: { id: string }[], key: string | null | undefined,
): string | null {
  if (!key) return null;
  return rows.find((r) => modelKeyOf(r.id) === key)?.id ?? null;
}
