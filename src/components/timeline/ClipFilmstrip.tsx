// A video clip's filmstrip: the frames it plays, as windows over the sprite
// ingest wrote (lib/filmstrip.ts has the why). A clip whose media has no
// sprite yet draws the plain strip every clip drew before.
import { memo, useMemo } from "react";
import { mediaUrl } from "../../lib/supabase";
import { asFilmstrip, filmstripTiles, slotCount, tileStyle } from "../../lib/filmstrip";
import { mirrors } from "../../lib/clipCrop";
import type { ClipOp } from "../../lib/db/types";

/** About how wide one thumbnail is on the lane — a 16:9 frame at the body's
 *  height, give or take. */
const SLOT_PX = 96;

const PLAIN = ["#2c3a58", "#26334f", "#2f3a52"];

export const ClipFilmstrip = memo(function ClipFilmstrip({ meta, inMs, durationMs, ops, px }: {
  /** `assets.meta` as stored — its identity is the memo key. */
  meta: unknown;
  inMs: number;
  durationMs: number;
  ops: ClipOp[] | null | undefined;
  /** The clip's width on screen. */
  px: number;
}) {
  const strip = useMemo(() => asFilmstrip(meta), [meta]);
  const n = slotCount(px, SLOT_PX);
  const tiles = useMemo(
    () => (strip ? filmstripTiles({ in_ms: inMs, duration_ms: durationMs, ops: ops ?? [] }, strip, n) : null),
    [strip, inMs, durationMs, ops, n]);
  const url = strip ? mediaUrl(strip.key) : null;
  // A flipped clip plays a mirrored picture, so its thumbnails are mirrored
  // too — per TILE, never the row, which would also run time backwards.
  const flip = useMemo(() => {
    const m = mirrors(ops ?? []);
    return m.x || m.y ? `scale(${m.x ? -1 : 1}, ${m.y ? -1 : 1})` : undefined;
  }, [ops]);
  if (!strip || !tiles || !url) {
    return (
      <div className="strip">
        {[0, 1, 2].map((i) => (
          <span key={i} style={{ background: `linear-gradient(160deg, ${PLAIN[i]}, #121a29)` }} />
        ))}
      </div>
    );
  }
  return (
    <div className="strip film">
      {tiles.map((t, k) => (
        <span key={k} style={{ backgroundImage: `url("${url}")`, ...tileStyle(t, strip.count), transform: flip }} />
      ))}
    </div>
  );
});
