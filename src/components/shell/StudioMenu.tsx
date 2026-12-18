// The settings button at the right end of the top bar. This build has no
// account, so what the hosted studio keeps in its account dialog is a short
// menu here: the engine and its models, the provider keys, the two ComfyUI
// surfaces, and how the app looks.
import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { Boxes, Check, KeyRound, Laptop, Settings, Workflow } from "lucide-react";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { isDesktop } from "../../lib/desktop";
import {
  ACCENT_CHOICES, getUserPrefs, setLocalUserPrefs, subscribeUserPrefs, type ThemeChoice,
} from "../../lib/userPrefs";

const ACCENT_LABEL: Record<string, string> = {
  "#F2C14E": "Marigold", "#7CC4FF": "Sky", "#FF9B7A": "Coral", "#9BDB8A": "Sage",
};
const THEMES: [ThemeChoice, string][] = [["dark", "Dark"], ["light", "Light"], ["system", "System"]];

export default function StudioMenu({ projectId }: { projectId?: string | null }) {
  const nav = useNavigate();
  const ws = useWorkspaceStore();
  const prefs = useSyncExternalStore(subscribeUserPrefs, getUserPrefs, getUserPrefs);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const go = (fn: () => void) => () => { setOpen(false); fn(); };

  return (
    <div ref={wrap} style={{ position: "relative", flex: "0 0 auto" }}>
      <button ref={trigger} type="button" className={"ws-icobtn qs-setbtn" + (open ? " on" : "")}
              aria-label="Settings" title="Settings: the engine, models, API keys and appearance"
              aria-haspopup="menu" aria-expanded={open}
              onClick={() => setOpen((o) => !o)}>
        <Settings size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="ws-menu ns-l2 ns-pop qs-setmenu" role="menu" aria-label="Settings">
          {/* The engine and the keychain are the desktop shell's: a browser
              tab has neither, so it offers neither. */}
          {isDesktop() && (
            <>
              <button type="button" role="menuitem" className="ws-menu-row"
                      onClick={go(() => ws.openModal({ kind: "engine" }))}>
                <Laptop size={15} aria-hidden="true" />Engine and models
              </button>
              <button type="button" role="menuitem" className="ws-menu-row"
                      onClick={go(() => ws.openModal({ kind: "engine", tab: "keys" }))}>
                <KeyRound size={15} aria-hidden="true" />API keys
              </button>
            </>
          )}
          <button type="button" role="menuitem" className="ws-menu-row" onClick={go(() => nav("/workflows"))}>
            <Workflow size={15} aria-hidden="true" />Workflows
          </button>
          <button type="button" role="menuitem" className="ws-menu-row"
                  onClick={go(() => ws.openModal({ kind: "civitai", projectId: projectId ?? null }))}>
            <Boxes size={15} aria-hidden="true" />Community hub
          </button>
          <div className="ws-menu-sep" />
          <div className="qs-setlook">
            <span className="ws-menu-label">Appearance</span>
            <div className="qs-seg" role="group" aria-label="Theme">
              {THEMES.map(([id, label]) => (
                <button key={id} type="button" aria-pressed={prefs.theme === id}
                        className={prefs.theme === id ? "on" : ""}
                        onClick={() => setLocalUserPrefs({ theme: id })}>{label}</button>
              ))}
            </div>
            <div className="qs-setaccents" role="group" aria-label="Accent colour">
              {ACCENT_CHOICES.map((hex) => {
                const on = prefs.accent.toUpperCase() === hex;
                return (
                  <button key={hex} type="button" aria-pressed={on}
                          aria-label={`Accent ${ACCENT_LABEL[hex]}`} title={ACCENT_LABEL[hex]}
                          style={{ background: hex }}
                          onClick={() => setLocalUserPrefs({ accent: hex })}>
                    {on && <Check size={12} strokeWidth={2.5} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
