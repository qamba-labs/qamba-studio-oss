/** Which clip a dissolve comes FROM, as the render builds it (ED-2,
 *  research/maestro2/editor-llm-lora-perf.md).
 *
 *  `worker/handlers/render.py` `_assemble_pairwise` holds the outgoing piece's
 *  last frame and dissolves the incoming one in from the cut, so the programme
 *  keeps its length. The piece before a transition is whatever V1 laid down
 *  right before it — the previous clip when the two touch, and a black GAP
 *  piece when they do not (`v1_layout`). So a clip is held only when it ends
 *  within a frame of the incoming start; across a gap the dissolve is from
 *  black, which is what the stage shows with nothing held. Pure. */
export interface LaneClip { id: string; t_start_ms: number; duration_ms: number }

/** One frame at 24 fps: the slack an "adjacent" end is allowed. */
export const TOUCH_MS = 1000 / 24;
/** Where a held clip parks: half a frame before its own end. */
export const HALF_FRAME_MS = 1000 / 48;

export function heldFor<T extends LaneClip>(lane: readonly T[], incoming: T): T | null {
  let best: T | null = null;
  for (const c of lane) {
    if (c.id === incoming.id) continue;
    const end = c.t_start_ms + c.duration_ms;
    if (end > incoming.t_start_ms + TOUCH_MS || end < incoming.t_start_ms - TOUCH_MS) continue;
    if (c.t_start_ms >= incoming.t_start_ms) continue;
    if (!best || end > best.t_start_ms + best.duration_ms) best = c;
  }
  return best;
}
