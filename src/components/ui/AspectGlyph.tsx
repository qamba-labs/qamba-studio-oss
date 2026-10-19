// A frame drawn in the shape it names — "16:9" as a wide box, "9:16" as a tall
// one — so an aspect picker can be read by shape before anyone parses digits.
// The new-project form already drew these; the composer's menu and the
// settings switch printed the ratio alone, so the same four choices looked
// different in each place.
//
// Always the same square footprint (the LONG edge is `size`), so a column of
// them lines up and a label beside one never moves when the aspect changes.
import React from "react";

export default function AspectGlyph({ ratio, size = 14, title }: {
  /** width / height */
  ratio: number;
  size?: number;
  title?: string;
}) {
  const r = Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9;
  const w = r >= 1 ? size : Math.max(4, Math.round(size * r));
  const h = r >= 1 ? Math.max(4, Math.round(size / r)) : size;
  return (
    <span className="ws-aspectglyph" style={{ width: size, height: size }}
          aria-hidden={title ? undefined : true} title={title}>
      <i style={{ width: w, height: h }} />
    </span>
  );
}

