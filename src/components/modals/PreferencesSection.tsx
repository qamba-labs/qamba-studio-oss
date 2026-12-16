// Appearance, on this machine.
//
// It sits in the local-engine window because that window is already the
// place for things that belong to the machine rather than to a project:
// the engine, its weights, the local models, the API keys. A theme is the
// same kind of fact. Putting it in project settings would have made the
// page colour a property of one film.
import React, { useState } from "react";
import { saveTheme, readTheme, type Theme } from "../../lib/theme";

const CHOICES: { id: Theme; label: string; note: string }[] = [
  { id: "dark", label: "Dark", note: "the studio default" },
  { id: "light", label: "Light", note: "for a bright room" },
];

export default function PreferencesSection() {
  const [theme, setTheme] = useState<Theme>(() => readTheme());

  const pick = (next: Theme) => {
    setTheme(saveTheme(next));
  };

  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const i = CHOICES.findIndex((c) => c.id === theme);
    const next = e.key === "ArrowRight" || e.key === "ArrowDown" ? (i + 1) % CHOICES.length
      : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (i - 1 + CHOICES.length) % CHOICES.length
      : -1;
    if (next < 0) return;
    e.preventDefault();
    pick(CHOICES[next].id);
    const btns = e.currentTarget.querySelectorAll<HTMLElement>("[data-rove]");
    btns[next]?.focus();
  };

  return (
    <div className="ws-card en-pref">
      <span className="ws-mlabel">APPEARANCE</span>
      <p className="en-pref-lead">
        Dark or light, for every screen on this machine. It is remembered here,
        not on a project.
      </p>
      <div role="radiogroup" aria-label="Theme" className="en-theme" onKeyDown={onKey}>
        {CHOICES.map((c) => {
          const on = c.id === theme;
          return (
            <button key={c.id} type="button" role="radio" aria-checked={on}
                    data-rove tabIndex={on ? 0 : -1}
                    className={on ? "on" : ""}
                    onClick={() => pick(c.id)}>
              <span className={`en-swatch ${c.id}`} aria-hidden="true" />
              <span className="en-theme-name">{c.label}</span>
              <span className="en-theme-note">{c.note}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
