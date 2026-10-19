// What the Shots rail (ContextPanel) has to fetch to draw a row per block —
// and nothing more. Pure, so node --test can pin it (shotsRail.test.ts).
//
// A row shows ONE picture: the block's active take, else the take its placed
// clip is pinned to, else any take of the block, else the placed clip's own
// media. The loader used to fetch every take of every block and then an asset
// row for each of them plus every clip on the timeline — 351 takes and ~550
// asset rows in seven 80-id requests for a 145-block storyboard — to draw 145
// thumbnails, on every tick of a render pass. That was most of the request
// storm of 2026-09-25 (see hooks/liveSchedule.ts).
//
// So: a block WITH an active take needs that take and its asset, and no other
// take of it can ever reach the screen. Only a block without one falls back to
// its takes (the pinned-clip take is one of them — a pin naming another
// block's take is ignored, see blockSync.pinnedTakeAsset), and only a block no
// take resolves for needs its clip's media.

export interface ShotBlock {
  id: string;
  active_take_id: string | null;
}
export interface ShotTake {
  id: string;
  block_id: string;
  asset_id: string;
}
export interface ShotClip {
  block_id: string | null;
  take_id: string | null;
  asset_id: string | null;
}

export interface ShotTakePlan {
  /** Takes to fetch by id — each block's active take. */
  takeIds: string[];
  /** Blocks with NO active take: every take of these is fetched, since which
   *  one the row shows is decided by what is there. Usually empty. */
  fallbackBlockIds: string[];
}

export function shotTakePlan(blocks: ShotBlock[]): ShotTakePlan {
  const takeIds = new Set<string>();
  const fallback: string[] = [];
  for (const b of blocks) {
    if (b.active_take_id) takeIds.add(b.active_take_id);
    else fallback.push(b.id);
  }
  return { takeIds: [...takeIds], fallbackBlockIds: fallback };
}

/** The placed clip a row reads — the FIRST clip naming the block, which is
 *  what the rail's `clipForBlock` has always taken. */
export function clipOf<C extends ShotClip>(clips: C[], blockId: string): C | undefined {
  return clips.find((c) => c.block_id === blockId);
}

/** The take a row draws, in the rail's own precedence. `takeByBlockId` holds
 *  the fallback blocks' takes only (see shotTakePlan). */
export function shotTakeOf<T extends ShotTake>(
  b: ShotBlock,
  clip: ShotClip | undefined,
  takeById: Map<string, T>,
  takeByBlockId: Map<string, T>,
): T | null {
  const pinned = clip?.take_id ? takeById.get(clip.take_id) : undefined;
  return (b.active_take_id ? takeById.get(b.active_take_id) : undefined)
    // A pin naming ANOTHER block's take is ignored, as blockSync.pinnedTakeAsset
    // ignores it: that is a different shot's footage.
    ?? (pinned?.block_id === b.id ? pinned : undefined)
    ?? takeByBlockId.get(b.id)
    ?? null;
}

/** Asset ids the rail draws: each block's chosen take's media, else — only
 *  where no take resolved — its placed clip's. De-duplicated. */
export function shotAssetIds<T extends ShotTake>(
  blocks: ShotBlock[],
  clips: ShotClip[],
  takeById: Map<string, T>,
  takeByBlockId: Map<string, T>,
): string[] {
  const out = new Set<string>();
  for (const b of blocks) {
    const clip = clipOf(clips, b.id);
    const take = shotTakeOf(b, clip, takeById, takeByBlockId);
    if (take?.asset_id) out.add(take.asset_id);
    else if (clip?.asset_id) out.add(clip.asset_id);
  }
  return [...out];
}

/** Split `ids` into `size`-long runs for `.in()` filters, which ride in the URL. */
export function chunkIds(ids: string[], size = 80): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}
