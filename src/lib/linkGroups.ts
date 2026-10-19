// LINK GROUPS AND DISABLED CLIPS — the pure half.
//
// A link group (`clips.link_group_id`) is a set of clips that SELECT as one:
// press any member and the whole group is the selection, so every
// multi-clip action the editor already has — the rigid drag, the nudge,
// delete, copy, duplicate — moves the group together. That is the whole
// mechanism, on purpose: a title, a music cue and the picture they belong to
// stay together without a second geometry-mirroring rule beside the A/V
// pair's (`linked_clip_id`), which stays what it is.
//
// A disabled clip (`clips.disabled`) stays on the cut and does not play: the
// preview skips it, and the render (worker/handlers/render.py) treats its
// slot as a gap — black and silent on V1, nothing on an audio lane.

type Grouped = { id: string; link_group_id?: string | null };

/** Every clip in `clip`'s group (itself included), or just `[clip.id]`. */
export function linkGroupOf(clips: readonly Grouped[], clip: Grouped): string[] {
  const g = clip.link_group_id;
  if (!g) return [clip.id];
  const ids = clips.filter((c) => c.link_group_id === g).map((c) => c.id);
  return ids.includes(clip.id) ? ids : [clip.id, ...ids];
}

/** A selection widened to whole groups — the order kept, members appended. */
export function expandToGroups(clips: readonly Grouped[], ids: readonly string[]): string[] {
  const byId = new Map(clips.map((c) => [c.id, c]));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const c = byId.get(id);
    for (const m of c ? linkGroupOf(clips, c) : [id]) {
      if (!seen.has(m)) { seen.add(m); out.push(m); }
    }
  }
  return out;
}

/**
 * Fresh group ids for a pasted set: members that were grouped together are
 * grouped together again, under a NEW id — joining the originals' group
 * would make a copy and its source select as one. A group only one member of
 * which was copied is not a group any more.
 */
export function remapGroups(
  groupIds: readonly (string | null | undefined)[],
  fresh: () => string,
): (string | null)[] {
  const count = new Map<string, number>();
  for (const g of groupIds) if (g) count.set(g, (count.get(g) ?? 0) + 1);
  const next = new Map<string, string>();
  return groupIds.map((g) => {
    if (!g || (count.get(g) ?? 0) < 2) return null;
    if (!next.has(g)) next.set(g, fresh());
    return next.get(g)!;
  });
}

/** Does this clip play? The preview's and the render's one question. */
export const clipPlays = (c: { disabled?: boolean | null }) => !c.disabled;
