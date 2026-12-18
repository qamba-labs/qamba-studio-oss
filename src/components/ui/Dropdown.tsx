// One anchored dropdown for the whole app: a trigger you render, a panel that
// closes on outside click or Escape. Exists so pickers stop reaching for
// native <select> (which ignores the theme and clips its own label) and so the
// top bar and the scene editor share one behaviour instead of two.
//
// The panel is portalled to <body> and positioned `fixed` off the trigger's
// rect. Absolute positioning worked while every menu lived in the top bar, but
// inside a modal's scrolling column the panel got clipped by the column and
// stacked under sibling cards — the picker rendered fine and was simply not
// visible. Fixed + portal takes it out of every ancestor's overflow and
// stacking context; the cost is repositioning on scroll/resize, below.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "../../styles/qs-tools.css";

/** A phone-width window: the menu becomes a bottom sheet (boards PhonePicker,
 *  PhonePickerVideo) — a 260px panel anchored to a 30px chip is unreadable at
 *  390px and its rows are too short to hit with a thumb. Read at OPEN, so a
 *  window resized while a menu is open keeps the shape it opened with. */
const PHONE_Q = "(max-width: 600px)";
const isPhone = () => typeof window !== "undefined" && !!window.matchMedia?.(PHONE_Q).matches;

const MARGIN = 8;   // keep the panel this far from any viewport edge
const GAP = 7;      // matches the old `top: calc(100% + 7px)`

/** Every open dropdown, oldest first — i.e. outermost first when they nest.
 *
 * Dropdowns nest: a picker inside a picker's panel (the LoRA stack's "add a
 * LoRA" lives inside the style-LoRAs menu). Because every panel portals to
 * <body>, an inner panel is NOT a DOM descendant of the outer one, so the outer
 * one's own contains() check called the inner click "outside" and closed on
 * mousedown — taking the inner panel down with it before its click could land.
 * The option looked like it did nothing at all.
 *
 * So containment is answered against the whole stack rather than one panel: a
 * click closes only the dropdowns opened *after* the deepest one it landed in.
 */
interface OpenEntry {
  anchor: React.RefObject<HTMLDivElement | null>;
  panel: React.RefObject<HTMLDivElement | null>;
  close: () => void;
}
const openStack: OpenEntry[] = [];

const hitIndex = (t: Node) => {
  let idx = -1;
  openStack.forEach((e, i) => {
    if (e.anchor.current?.contains(t) || e.panel.current?.contains(t)) idx = i;
  });
  return idx;
};

export default function Dropdown({
  trigger, children, width = 260, align = "left", maxHeight = "60vh", className,
  panelClassName, sheetTitle,
}: {
  trigger: (o: { open: boolean; toggle: () => void }) => React.ReactNode;
  /** receives `close` so a row can dismiss the menu after acting */
  children: (close: () => void) => React.ReactNode;
  width?: number;
  align?: "left" | "right";
  maxHeight?: number | string;
  /** On the ANCHOR, not the panel. A dropdown sitting in a flex toolbar has to
   *  be able to shrink, and the anchor is the flex item — styling the trigger
   *  alone leaves a `min-width: auto` wrapper that refuses to give up a pixel,
   *  so a long label pushes the rest of the row off the end instead of
   *  ellipsising. */
  className?: string;
  /** Extra classes on the PANEL (the portalled menu). */
  panelClassName?: string;
  /** The bottom sheet's heading on a phone. Optional: a picker's group
   *  headers already say what the list is. */
  sheetTitle?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; maxH: number; up: boolean } | null>(null);
  const [sheet, setSheet] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const place = () => {
    const a = anchorRef.current?.getBoundingClientRect();
    if (!a) return;
    const vh = window.innerHeight, vw = window.innerWidth;
    const below = vh - a.bottom - GAP - MARGIN;
    const above = a.top - GAP - MARGIN;
    // flip up only when down is genuinely cramped and up is roomier
    const up = below < 200 && above > below;
    const h = panelRef.current?.offsetHeight ?? 0;
    const top = up ? Math.max(MARGIN, a.top - GAP - h) : a.bottom + GAP;
    const rawLeft = align === "right" ? a.right - width : a.left;
    const left = Math.max(MARGIN, Math.min(rawLeft, vw - width - MARGIN));
    setPos({ top, left, maxH: Math.max(140, up ? above : below), up });
  };

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    if (sheet) return;
    place();
    // second pass once the panel has a height (flip-up needs it)
    const r = requestAnimationFrame(place);
    const el = panelRef.current;
    const ro = typeof ResizeObserver !== "undefined" && el
      ? new ResizeObserver(() => place())
      : null;
    if (ro && el) ro.observe(el);
    return () => {
      cancelAnimationFrame(r);
      ro?.disconnect();
    };
  }, [open, width, align, sheet]);

  useEffect(() => {
    if (!open) return;
    const entry: OpenEntry = {
      anchor: anchorRef, panel: panelRef, close: () => setOpen(false),
    };
    openStack.push(entry);

    const onDown = (e: MouseEvent) => {
      const mine = openStack.indexOf(entry);
      if (mine === -1) return;
      // Close only what was opened deeper than wherever the click landed, so a
      // nested menu can be used without its parent yanking it out from under it.
      if (mine > hitIndex(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Innermost first: one Escape should peel one layer, not the whole stack
      // (and not the modal behind it either).
      if (openStack[openStack.length - 1] !== entry) return;
      e.stopPropagation();
      setOpen(false);
    };
    const onMove = () => { if (!sheet) place(); };
    // defer: the click that opened this is still propagating
    const t = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onMove);
    // capture: catch scrolls on any ancestor, not just the window
    window.addEventListener("scroll", onMove, true);
    return () => {
      clearTimeout(t);
      const i = openStack.indexOf(entry);
      if (i !== -1) openStack.splice(i, 1);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open, sheet]);

  const toggle = () => setOpen((o) => {
    if (!o) setSheet(isPhone());
    return !o;
  });
  const close = () => setOpen(false);

  return (
    <div className={className} style={{ position: "relative" }} ref={anchorRef}>
      {trigger({ open, toggle })}
      {open && sheet && createPortal(
        <>
          {/* Outside the panel on purpose: a press here is "outside" to the
              stack test below, which is what closes the sheet. */}
          <div className="qs-sheetscrim" aria-hidden="true" />
          <div ref={panelRef} role="dialog" aria-modal="true"
               className={"ws-menu ns-l2 qs-sheet" + (panelClassName ? ` ${panelClassName}` : "")}>
            <span className="qs-grab" aria-hidden="true" />
            {sheetTitle && <div className="qs-sheethead">{sheetTitle}</div>}
            {children(close)}
          </div>
        </>,
        document.body,
      )}
      {open && !sheet && createPortal(
        // Grows from the trigger (`.qs-drop`, transform-origin on the side it
        // opened from). The first placement happens in a layout effect, before
        // paint, so the entrance starts where the panel is actually drawn.
        <div ref={panelRef}
             className={"ws-menu ns-l2 qs-drop " + (pos?.up ? "up" : "dn")
               + (align === "right" ? " right" : "")
               + (panelClassName ? ` ${panelClassName}` : "")}
             style={{
               position: "fixed", zIndex: 320,
               top: pos?.top ?? -9999, left: pos?.left ?? -9999,
               width,
               maxHeight: pos
                 ? `min(${typeof maxHeight === "number" ? `${maxHeight}px` : maxHeight}, ${pos.maxH}px)`
                 : maxHeight,
               visibility: pos ? "visible" : "hidden",
             }}>
          {children(close)}
        </div>,
        document.body,
      )}
    </div>
  );
}
