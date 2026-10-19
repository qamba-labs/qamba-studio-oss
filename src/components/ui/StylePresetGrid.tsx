// The style presets as picture tiles — one component, two surfaces.
//
// The project settings sidebar (ContextPanel) drew these as image cards and
// the generation-settings modal drew the same six presets as small pills with
// a 18px round thumbnail, so one choice looked like two different controls
// depending on where you opened it. The tile is the better of the two: the
// picture IS the preset, and a pill shrinks it to a dot. What differs between
// the surfaces is only how wide they are, which `wide` answers.
import React from "react";
import { Check } from "lucide-react";
import { STYLE_PRESETS, type StylePreset } from "../../lib/projectSettings";

export default function StylePresetGrid({ isActive, onPick, disabled, wide }: {
  /** Which preset the project is on. A predicate rather than an id because
   *  the two callers decide it differently — the sidebar also honours the
   *  legacy `projects.style` token when no guide has been written. */
  isActive: (p: StylePreset) => boolean;
  onPick: (p: StylePreset) => void;
  disabled?: boolean;
  /** Fill a wide surface (the settings modal) instead of the sidebar's two
   *  columns — as many tiles a row as fit, never narrower than one label. */
  wide?: boolean;
}) {
  return (
    <div className={"ws-preset-grid" + (wide ? " wide" : "")} role="group" aria-label="Style presets">
      {STYLE_PRESETS.map((p) => {
        const on = isActive(p);
        return (
          <button key={p.id} type="button"
                  className={"ws-preset-card" + (on ? " on" : "")}
                  disabled={disabled}
                  aria-pressed={on}
                  title={`${p.label}\n${p.guide}`}
                  onClick={() => onPick(p)}>
            <img src={p.image} alt="" className="ws-preset-card-img" />
            <div className="ws-preset-card-overlay" />
            {/* In its own corner rather than beside the name: sharing the title
                row, it truncated "Anime (2D)" to "Anime (…". */}
            {on && (
              <span className="ws-preset-card-badge">
                <Check size={10} strokeWidth={3} aria-hidden /> Active
              </span>
            )}
            <div className="ws-preset-card-content">
              <span className="ws-preset-card-title">{p.label}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
