/** Which blocks a "selected scenes" launch queues.

`launch_render` already does this when the payload carries `render_scenes`:
a block is queued when it touches any named scene, and the rest of the plan
is written and left `planned`. A queued block whose predecessor is not queued
opens without that frame. This is the same rule, asked before the click so
the review can say it.
*/

export interface PilotBlock {
  id: string;
  idx: number;
  scene_ids: readonly string[];
  chain_from_block_id: string | null;
}

export function pilotBlocks(blocks: readonly PilotBlock[], sceneIds: ReadonlySet<string>): {
  queued: PilotBlock[];
  /** idx of a queued block that chains from one this launch will not queue */
  opensCold: number[];
} {
  const queued = blocks.filter((b) => b.scene_ids.some((id) => sceneIds.has(id)));
  const ids = new Set(queued.map((b) => b.id));
  const opensCold = queued
    .filter((b) => b.chain_from_block_id != null && !ids.has(b.chain_from_block_id))
    .map((b) => b.idx);
  return { queued, opensCold };
}

/** "b3" or "b3, b4 and b6" — the storyboard's own numbering, idx + 1. */
export function formatBlockRefs(idxs: readonly number[]): string {
  const names = idxs.map((i) => `b${i + 1}`);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
