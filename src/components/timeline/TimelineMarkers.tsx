// Markers on the ruler, their lines through the lanes, and the small editor a
// double-click opens. The rules (labels, colours, the half-frame dedupe,
// jump-to-edit) live in lib/markers.ts; the rows and undo in the store.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Trash2 } from "lucide-react";
import { useTimelineStore } from "../../stores/useTimelineStore";
import { usePlaybackStore } from "../../stores/usePlaybackStore";
import { MARKER_COLORS, markerHex } from "../../lib/markers";
import { smpte } from "../../lib/timecode";
import { emitTimelineNote } from "../../lib/timelineSignals";
import type { TimelineMarker } from "../../lib/db/types";

/** The diamonds, inside `.ws-rulertrack` (percent of the timeline). */
export function RulerMarkers({ pct, fps, onEdit }: {
  pct: (ms: number) => number;
  fps: number;
  onEdit: (m: TimelineMarker, anchor: DOMRect) => void;
}) {
  const markers = useTimelineStore((s) => s.markers);
  const remove = useTimelineStore((s) => s.removeMarker);
  const seek = usePlaybackStore((s) => s.seek);
  return (
    <>
      {markers.map((m) => (
        <button key={m.id} type="button" className="ws-marker"
                style={{ left: `${pct(m.t_ms)}%`, ["--mk" as string]: markerHex(m.color) }}
                title={`${m.label || "Marker"} · ${smpte(m.t_ms, fps)}`
                  + (m.note ? `\n${m.note}` : "")
                  + "\nClick to go there · double-click to edit · right-click to remove"}
                // The ruler scrubs on pointerdown; a marker is a button on it.
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); seek(m.t_ms); }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onEdit(m, (e.currentTarget as HTMLElement).getBoundingClientRect());
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  remove(m.id);
                  emitTimelineNote(`Removed “${m.label || "marker"}” — ⌘Z puts it back.`);
                }}>
          <i />
          {m.label && <span>{m.label}</span>}
        </button>
      ))}
    </>
  );
}

/** One hairline per marker through every lane (inside `.ws-playhead-wrap`). */
export function MarkerLines({ pct }: { pct: (ms: number) => number }) {
  const markers = useTimelineStore((s) => s.markers);
  return (
    <>
      {markers.map((m) => (
        <span key={m.id} className="ws-markerline"
              style={{ left: `${pct(m.t_ms)}%`, ["--mk" as string]: markerHex(m.color) }} />
      ))}
    </>
  );
}

/**
 * Rename, recolour, annotate or remove one marker. Portalled to `<body>`:
 * the ruler and the timeline slab both carry a `backdrop-filter`, which makes
 * them the containing block for anything fixed inside them — an in-place
 * popover would be positioned against the slab and clipped by the ruler.
 */
export function MarkerEditor({ marker, anchor, fps, onClose }: {
  marker: TimelineMarker;
  anchor: DOMRect;
  fps: number;
  onClose: () => void;
}) {
  const patch = useTimelineStore((s) => s.patchMarker);
  const remove = useTimelineStore((s) => s.removeMarker);
  const live = useTimelineStore((s) => s.markers.find((m) => m.id === marker.id));
  const [label, setLabel] = useState(marker.label);
  const [note, setNote] = useState(marker.note ?? "");
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { input.current?.select(); }, []);
  // Removed elsewhere (another tab, an undo) — nothing left to edit.
  useEffect(() => { if (!live) onClose(); }, [live, onClose]);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) commit();
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  });

  const commit = () => {
    const next = { label: label.trim(), note: note.trim() ? note : null };
    if (next.label !== marker.label || next.note !== (marker.note ?? null)) patch(marker.id, next);
    onClose();
  };

  const W = 250;
  const left = Math.max(8, Math.min(window.innerWidth - W - 8, anchor.left + anchor.width / 2 - W / 2));
  const top = Math.min(window.innerHeight - 220, anchor.bottom + 6);
  return createPortal(
    <div className="ws-markered" ref={box} style={{ left, top, width: W }} data-keys="own"
         onKeyDown={(e) => {
           // Its keys are its own: Delete in the note must not delete a clip.
           e.stopPropagation();
           if (e.key === "Escape") { e.preventDefault(); onClose(); }
           if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") { e.preventDefault(); commit(); }
         }}>
      <div className="ws-markered-head">
        <span className="mono">{smpte(live?.t_ms ?? marker.t_ms, fps)}</span>
        <button type="button" className="ws-markered-del" title="Remove this marker (⌘Z puts it back)"
                onClick={() => { remove(marker.id); onClose(); }}>
          <Trash2 size={12} />
        </button>
      </div>
      <input ref={input} className="ws-markered-name" value={label} placeholder="Marker name"
             aria-label="Marker name" onChange={(e) => setLabel(e.target.value)} />
      <div className="ws-markered-colors" role="radiogroup" aria-label="Colour">
        {MARKER_COLORS.map((c) => (
          <button key={c.id} type="button" role="radio" title={c.name} aria-label={c.name}
                  aria-checked={(live?.color ?? marker.color) === c.id}
                  className={(live?.color ?? marker.color) === c.id ? "on" : ""}
                  style={{ background: c.hex }}
                  onClick={() => patch(marker.id, { color: c.id })} />
        ))}
      </div>
      <textarea className="ws-markered-note" rows={3} value={note} placeholder="Note (optional)"
                aria-label="Note" onChange={(e) => setNote(e.target.value)} />
      <div className="ws-markered-foot">
        <button type="button" className="ws-microbtn" onClick={onClose}>Cancel</button>
        <button type="button" className="ws-microbtn accent" onClick={commit}>Done</button>
      </div>
    </div>,
    document.body,
  );
}
