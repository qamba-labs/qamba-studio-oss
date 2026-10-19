// THE ON-CANVAS GIZMO (ED-11): the selected clip's layer drawn as a box on the
// stage, moved by dragging it and scaled from its corners, snapping to the
// frame and to the other layers on screen.
//
// Everything is computed in TIMELINE pixels (lib/layerLook.layerInFrame, and
// lib/canvasSnap for the guides) and converted to stage pixels once, at the
// draw — the unit the render moves a layer in, so the box on screen is the box
// the file will have. A drag writes the same transform op the inspector's
// sliders do, and is ONE undo step: the patches in flight are not undoable and
// `endGesture` records the difference, the timeline's own trim shape.
//
// Shown only while the transport is PAUSED with the playhead inside the clip:
// a box around a layer that is not on screen is a handle on nothing, and
// following a playing layer would re-render this every frame.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { sourceBox } from "../../lib/clipCrop";
import { layerInFrame, withTransform } from "../../lib/layerLook";
import { snapMove, snapScale, type Box, type Guides } from "../../lib/canvasSnap";
import type { Size } from "../../lib/layerGeometry";

/** How close, in SCREEN pixels, a line must be to catch. */
const SNAP_PX = 8;
const MIN_SCALE = 0.1, MAX_SCALE = 4;

export default function LayerGizmo({ stage, frameBox, frame }: {
  /** the stage in css px */ stage: Size;
  /** the cut's frame contained in the stage, css px */ frameBox: Size;
  /** the cut's own size, timeline px */ frame: Size | null;
}) {
  const selectedId = useTimelineStore((s) => s.selectedClipId);
  const clips = useTimelineStore((s) => s.clips);
  const tracks = useTimelineStore((s) => s.tracks);
  const assets = useTimelineStore((s) => s.assets);
  const playing = usePlaybackStore((s) => s.playing);
  const playheadMs = usePlaybackStore((s) => s.playheadMs);
  const [guides, setGuides] = useState<Guides | null>(null);
  const [live, setLive] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const clip = clips.find((c) => c.id === selectedId) ?? null;
  const track = clip ? tracks.find((t) => t.id === clip.track_id) : undefined;
  const k = frame && frameBox.w > 0 ? frameBox.w / frame.w : 0;
  const shown = !!(clip && frame && k > 0 && track?.kind === "video" && !track.locked
    && !playing && stage.w >= 360
    && playheadMs >= clip.t_start_ms && playheadMs < clip.t_start_ms + clip.duration_ms);

  /** The other layers on screen at the playhead — what this one can line up
   *  with. Each video lane shows the first clip covering the instant. */
  const others = useMemo<Box[]>(() => {
    if (!shown || !frame || !clip) return [];
    const out: Box[] = [];
    for (const t of tracks) {
      if (t.kind !== "video" || t.id === clip.track_id) continue;
      const c = clips.filter((x) => x.track_id === t.id)
        .sort((a, b) => a.t_start_ms - b.t_start_ms)
        .find((x) => playheadMs >= x.t_start_ms && playheadMs < x.t_start_ms + x.duration_ms);
      if (c) out.push(layerInFrame(c.ops, sourceBox(assets.get(c.asset_id)), frame).box);
    }
    return out;
  }, [shown, frame, clip, tracks, clips, assets, playheadMs]);

  // A drag in flight is abandoned, not left armed, if the gizmo goes away.
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  if (!shown || !clip || !frame) return null;
  const L = layerInFrame(clip.ops, sourceBox(assets.get(clip.asset_id)), frame);
  const ox = (stage.w - frameBox.w) / 2, oy = (stage.h - frameBox.h) / 2;
  const w = L.lw * L.scale, h = L.lh * L.scale;
  const tol = SNAP_PX / k;

  const begin = (e: React.PointerEvent, mode: "move" | "scale") => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const st = useTimelineStore.getState();
    const orig = { ...clip };
    const start = layerInFrame(orig.ops, sourceBox(assets.get(orig.asset_id)), frame);
    const sx = e.clientX, sy = e.clientY;
    // the corner's distance from the layer's centre, in screen px
    const rect = boxRef.current?.parentElement?.getBoundingClientRect();
    const cxs = (rect?.left ?? 0) + ox + start.cx * k, cys = (rect?.top ?? 0) + oy + start.cy * k;
    const d0 = Math.max(1, Math.hypot(sx - cxs, sy - cys));
    st.beginGesture(mode === "move" ? "Move layer" : "Scale layer");
    setLive(true);
    const move = (ev: PointerEvent) => {
      const free = ev.altKey;   // hold Alt to place without snapping
      if (mode === "move") {
        let tx = start.tx + (ev.clientX - sx) / k, ty = start.ty + (ev.clientY - sy) / k;
        let g: Guides = { v: [], h: [] };
        if (!free) {
          const b = { ...start.box, x: start.box.x + (tx - start.tx), y: start.box.y + (ty - start.ty) };
          const snap = snapMove(b, frame.w, frame.h, others, tol);
          tx += snap.dx; ty += snap.dy; g = snap.guides;
        }
        setGuides(g);
        st.patchClip(orig.id, { ops: withTransform(orig.ops, { tx, ty }) }, { undoable: false });
      } else {
        const d = Math.hypot(ev.clientX - cxs, ev.clientY - cys);
        let s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, start.scale * (d / d0)));
        let g: Guides = { v: [], h: [] };
        if (!free) {
          const snap = snapScale(start.cx, start.cy, start.unit.hw, start.unit.hh, s,
            frame.w, frame.h, others, tol);
          s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, snap.s)); g = snap.guides;
        }
        setGuides(g);
        st.patchClip(orig.id, { ops: withTransform(orig.ops, { scale: s }) }, { undoable: false });
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      stop.current = null;
      useTimelineStore.getState().endGesture();
      setGuides(null);
      setLive(false);
    };
    stop.current = up;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  /** Arrow keys nudge by a timeline pixel (Shift: ten). Handled HERE and
   *  stopped, so the timeline's own arrow keys do not also move the playhead. */
  const onKey = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    useTimelineStore.getState().patchClip(clip.id,
      { ops: withTransform(clip.ops, { tx: L.tx + d[0], ty: L.ty + d[1] }) },
      { coalesceKey: `nudge:${clip.id}` });
  };

  return (
    <>
      {guides?.v.map((x) => (
        <span key={`v${x}`} className="pv-guide v"
              style={{ left: ox + x * k, top: oy, height: frameBox.h }} />
      ))}
      {guides?.h.map((y) => (
        <span key={`h${y}`} className="pv-guide h"
              style={{ top: oy + y * k, left: ox, width: frameBox.w }} />
      ))}
      <div ref={boxRef} className={"pv-gizmo" + (live ? " live" : "")} tabIndex={0}
           data-keys="own"
           title="Drag to move · corners to scale · Alt: no snapping · arrows nudge"
           style={{ left: ox + (L.cx - w / 2) * k, top: oy + (L.cy - h / 2) * k,
                    width: w * k, height: h * k,
                    transform: L.rotate ? `rotate(${L.rotate}deg)` : undefined }}
           onPointerDown={(e) => begin(e, "move")}
           onKeyDown={onKey}>
        {(["tl", "tr", "bl", "br"] as const).map((c) => (
          <span key={c} className={`pv-gz-h ${c}`} onPointerDown={(e) => begin(e, "scale")} />
        ))}
        {live && (
          <span className="pv-gz-read mono">
            {Math.round(L.tx)}, {Math.round(L.ty)} · {Math.round(L.scale * 100)}%
          </span>
        )}
      </div>
    </>
  );
}
