// The three stages a storyboard moves through, counted (COSTU-55).
//
// A planning surface has to separate three different things that the old page
// blurred into one status colour: a STORYBOARD IMAGE (a panel or a user still
// on a shot), a GENERATED VIDEO (a block that has rendered at least once) and
// an ACCEPTED TAKE (a block with a chosen take that plays on the cut). Counted
// from the rows alone — nothing here is estimated.

export interface StageCounts {
  shots: number;
  drawn: number;       // shots with a storyboard image
  blocks: number;
  rendering: number;   // blocks queued or generating now
  rendered: number;    // blocks with video
  accepted: number;    // blocks with a chosen take
}

type BeatLike = { meta?: Record<string, unknown> | null };
type BlockLike = { status: string; active_take_id?: string | null };

export function stageCounts(beats: readonly BeatLike[], blocks: readonly BlockLike[]): StageCounts {
  return {
    shots: beats.length,
    drawn: beats.filter((b) => !!(b.meta?.still_asset_id || b.meta?.panel_asset_id)).length,
    blocks: blocks.length,
    rendering: blocks.filter((b) => b.status === "generating" || b.status === "queued").length,
    rendered: blocks.filter((b) => b.status === "generated" || !!b.active_take_id).length,
    accepted: blocks.filter((b) => !!b.active_take_id).length,
  };
}

/** Beats grouped under the block whose `beat_ids` names them — BY ID, never
 *  by position (a scene with 7 shots and 6 blocks has a block holding two).
 *
 *  ONE group per block, placed where its first beat appears, holding all of
 *  its beats in reading order — so a beat inserted in the middle of a block
 *  (director `add_beat`, the scene editor; unplanned until the next replan)
 *  can never split it into two heads with one React key (QA J1). A run of
 *  beats no block names becomes its own `block: null` group at the position
 *  it occupies, with `after` = the shot it follows, so it stays visible and
 *  says where it was inserted. `key` is unique within the result.
 *  Beats must be in reading order. */
export function groupBeatsByBlock<B extends { id: string }, K extends { id: string; beat_ids: string[] }>(
  beats: readonly B[], blocks: readonly K[],
): { key: string; block: K | null; items: B[]; after: B | null }[] {
  const groups: { key: string; block: K | null; items: B[]; after: B | null }[] = [];
  const byBlock = new Map<string, { key: string; block: K | null; items: B[]; after: B | null }>();
  let prev: B | null = null;
  for (const b of beats) {
    const blk = blocks.find((x) => x.beat_ids.includes(b.id)) ?? null;
    if (blk) {
      const g = byBlock.get(blk.id);
      if (g) g.items.push(b);
      else {
        const ng = { key: `b:${blk.id}`, block: blk, items: [b], after: null };
        byBlock.set(blk.id, ng); groups.push(ng);
      }
    } else {
      const tail = groups[groups.length - 1];
      if (tail && !tail.block && tail.items[tail.items.length - 1] === prev) tail.items.push(b);
      else groups.push({ key: `u:${b.id}`, block: null, items: [b], after: prev });
    }
    prev = b;
  }
  return groups;
}
