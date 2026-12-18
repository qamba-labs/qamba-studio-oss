// The dialog frame from the redesign: an unblurred scrim, a glass2 dialog at
// radius 22 that drops in from the top, a serif title with its context line
// under it, a quiet 32px close, and an optional footer (summary left, actions
// right). Every workspace modal composes this; qs-pages.css holds the look.
// The `icon` prop is still taken (and still used for nothing visible) so the
// forty dialogs that pass one keep compiling.
import React, { useEffect, useId, useRef } from "react";
import { Loader2, X } from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import "../../styles/qs-pages.css";

/** Open shells, innermost last. Escape and the Tab wrap belong to the top one
 *  only: a picker opened over the scene editor is a second shell, and one
 *  Escape must peel one layer, not both. */
const openShells: symbol[] = [];

const FOCUSABLE = [
  "a[href]", "button:not([disabled])", "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])", "textarea:not([disabled])", "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(",");

/** Is focus in something the user types into? Escape there first commits and
 *  leaves the field (the editors here autosave on blur, and a field torn out
 *  of the DOM does not reliably blur) — the next Escape closes the dialog. */
const isEditable = (el: Element | null) =>
  !!el && (el instanceof HTMLTextAreaElement
    || (el instanceof HTMLInputElement && !["checkbox", "radio", "button", "range", "submit"].includes(el.type))
    || (el as HTMLElement).isContentEditable);

/** The body a data-backed modal renders while its first fetch is in flight.
 *  Exists so "open the modal" and "have the data" stop being the same moment:
 *  a modal that returns null until its loader resolves is a click that does
 *  nothing on screen for the length of the round trips. */
export function ModalLoading({ label = "Loading…", minH = 180, error = null }: {
  label?: string; minH?: number; error?: Error | null;
}) {
  // An error is not "still loading": a spinner over a failed fetch spins
  // forever and reads as a hang. Say what happened instead.
  if (error) {
    return (
      <div className="ws-modalload" style={{ minHeight: minH, color: "#E57F70" }}>
        <span>Couldn't load — {String(error.message ?? error).slice(0, 140)}</span>
      </div>
    );
  }
  return (
    <div className="ws-modalload" style={{ minHeight: minH }}>
      <Loader2 size={16} className="ns-spin" />
      <span>{label}</span>
    </div>
  );
}

/**
 * THE MODAL TIERS, so a nested picker cannot open BEHIND the modal that opened
 * it — which is exactly what happened: `.ws-scrim`'s CSS default is a bare
 * `z-index`, and the four modals that use the raw scrim instead of this shell
 * inherited a number ABOVE the one every "opened from a modal" surface uses.
 * The reference picker rendered, took the clicks, and sat under the panel that
 * summoned it.
 *
 * Two tiers is all there is, and the rule is positional rather than numeric:
 * a modal is Z_MODAL, and anything a modal opens is Z_OVER_MODAL. A third
 * level would need a third name, not a bigger number.
 */
export const Z_MODAL = 94;
export const Z_OVER_MODAL = 150;

export default function ModalShell({
  icon, title, context, width, tall = false, maxH, z = Z_MODAL, tone = "accent",
  loading = false, loadingLabel, loadError = null,
  children, footer, headActions, onClose, aside, className,
}: {
  icon: React.ReactNode;
  title: React.ReactNode;
  context?: React.ReactNode;
  width: number;
  /** full-height modal (scene editor, camera picker, wizard) */
  tall?: boolean;
  maxH?: number;
  z?: number;
  /** The head icon's colour. `danger` for a modal whose primary action
   *  destroys something — a blue icon over a Delete button reads as a
   *  different dialog than the one it is. */
  tone?: "accent" | "danger";
  /** First fetch still in flight: render the frame now, a spinner body in
   *  place of children. The scrim, title and close all work immediately. */
  loading?: boolean;
  loadingLabel?: string;
  /** The loader failed — the body says so instead of spinning forever. */
  loadError?: Error | null;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  /** Sits left of the close button: state that belongs to the whole modal
   *  (record status, dirty flag, lock, prev/next) rather than to a field. */
  headActions?: React.ReactNode;
  onClose?: () => void;
  /** A left column the whole height of the dialog — settings and account put
   *  their section nav here. The head, body and footer stay on the right. */
  aside?: React.ReactNode;
  /** Extra class on the dialog, for a dialog that styles its own body. */
  className?: string;
}) {
  const ws = useWorkspaceStore();
  const close = onClose ?? ws.closeModal;
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  // Read through a ref so the key handler below never closes over a stale
  // `close` (the scene editor swaps scenes under a mounted shell).
  const closeRef = useRef(close);
  closeRef.current = close;

  // A real dialog: focus moves in on open and back to whatever opened it on
  // close; Tab stays inside; Escape closes the top-most shell. Before this the
  // shell was a styled div — Escape did nothing and Tab walked out into the
  // page behind the scrim.
  useEffect(() => {
    const me = Symbol("shell");
    openShells.push(me);
    const opener = document.activeElement as HTMLElement | null;
    const root = dialogRef.current;
    // Respect an autoFocus child (confirm dialogs focus their safe button).
    if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (openShells[openShells.length - 1] !== me || !root) return;
      if (e.key === "Escape") {
        // A nested control that handled Escape itself (a menu, a rename
        // field) marks the event; that press was its, not ours.
        if (e.defaultPrevented) return;
        const active = document.activeElement;
        if (active && root.contains(active) && isEditable(active)) {
          // Moving focus to the dialog blurs the field (its autosave runs) and
          // keeps focus INSIDE the dialog — a bare blur() drops it to <body>,
          // where Tab walks out behind the scrim and a screen reader loses
          // its place.
          root.focus({ preventScroll: true });
          e.preventDefault();
          return;
        }
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) { e.preventDefault(); root.focus(); return; }
      const first = items[0], last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === root)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = openShells.indexOf(me);
      if (i >= 0) openShells.splice(i, 1);
      // Only hand focus back if it would otherwise be lost to <body>.
      if (opener && document.contains(opener) && (!document.activeElement || document.activeElement === document.body)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <div className="ws-scrim qs-mscrim" style={{ zIndex: z }}
         onClick={(e) => e.target === e.currentTarget && close()}>
      <div className={"ws-modal ns-l3 ns-rise qs-modal" + (aside ? " qs-has-aside" : "") + (className ? ` ${className}` : "")}
           ref={dialogRef}
           role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
           style={{ width: "100%", maxWidth: width, ...(tall ? { height: "100%" } : {}),
                    ...(maxH ? { maxHeight: maxH } : {}) }}>
        {aside && <div className="qs-modal-aside">{aside}</div>}
        {/* Only an aside gets a wrapper: other stylesheets reach a dialog's
            body with `.ws-modal > …`, and a wrapper would break that. */}
        <Main wrap={!!aside}>
        <div className="ws-modal-head">
          <span className={"ws-modal-ico" + (tone === "danger" ? " danger" : "")} aria-hidden="true">{icon}</span>
          <div className="ws-modal-titles">
            <div className="ws-modal-t" id={titleId}>{title}</div>
            {context && <div className="ws-modal-c">{context}</div>}
          </div>
          {headActions && <div className="ws-modal-hacts">{headActions}</div>}
          <button className="ws-icobtn lg" onClick={close} aria-label="Close" title="Close (Esc)"><X size={16} /></button>
        </div>
        {loading ? <ModalLoading label={loadingLabel} error={loadError} /> : children}
        {!loading && footer && <div className="ws-modal-foot">{footer}</div>}
        </Main>
      </div>
    </div>
  );
}

function Main({ wrap, children }: { wrap: boolean; children: React.ReactNode }) {
  return wrap ? <div className="qs-modal-main">{children}</div> : <>{children}</>;
}

/** Flat inner card (glass panels contain flat cards, never nested glass). */
export function Card({ label, children, style }: {
  label?: string; children: React.ReactNode; style?: React.CSSProperties;
}) {
  return (
    <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 9, ...style }}>
      {label && <span className="ws-mlabel">{label}</span>}
      {children}
    </div>
  );
}
