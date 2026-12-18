// Appearance, where assets are stored, and which models the menus list, on
// this machine.
//
// It sits in the local-engine window because that window is already the
// place for things that belong to the machine rather than to a project:
// the engine, its weights, the local models, the API keys. A theme is the
// same kind of fact. Putting it in project settings would have made the
// page colour a property of one film. Which models a menu offers is the
// same kind of fact: it is this machine's list, and a shared project must
// not arrive with someone else's unticks.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { saveTheme, readTheme, type Theme } from "../../lib/theme";
import { loadCatalog } from "../../lib/catalog";
import { visibleProviders } from "../../lib/byokProviders";
import {
  customRow, pickerGroups, type PickerGroup,
} from "../../lib/byokCatalog";
import { removeCustomModel, setShown } from "../../lib/byok";
import { useByok } from "../../hooks/useByok";
import {
  GROK_CLI_IMAGE_ID, GROK_CLI_VIDEO_ID, grokCliRow,
} from "../../lib/grokCli";
import {
  KLING_MCP_FLASH, KLING_MCP_IMAGE, KLING_MCP_VIDEO, klingMcpRow,
} from "../../lib/klingMcp";
import type { ModelCatalogRow } from "../../lib/db/types";
import AssetStorageCard from "./AssetStorageCard";
import McpCard from "./McpCard";

const CHOICES: { id: Theme; label: string; note: string }[] = [
  { id: "dark", label: "Dark", note: "the studio default" },
  { id: "light", label: "Light", note: "for a bright room" },
];

const KINDS = ["image", "video", "audio"] as const;
type MenuKind = (typeof KINDS)[number];
const KIND_LABEL: Record<MenuKind, string> = {
  image: "Image", video: "Video", audio: "Audio",
};

function ThemeCard() {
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

function GroupTick({ ids, hidden }: { ids: string[]; hidden: Set<string> }) {
  const ref = useRef<HTMLInputElement>(null);
  const shown = ids.filter((id) => !hidden.has(id)).length;
  const all = ids.length > 0 && shown === ids.length;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = shown > 0 && shown < ids.length;
  }, [shown, ids.length]);
  return (
    <input ref={ref} type="checkbox" checked={all}
           aria-label={all ? "Hide these models" : "Show these models"}
           onChange={() => setShown(ids, !all)} />
  );
}

function ModelMenus({ groups }: { groups: PickerGroup[] }) {
  const { config } = useByok();
  const hidden = useMemo(() => new Set(config.hidden), [config.hidden]);
  // One menu at a time. Image, video and audio never share a picker, so
  // listing all three here is the same long list the menus had.
  const [kind, setKind] = useState<MenuKind>("image");
  const view = useMemo(
    () => groups
      .map((g) => ({ ...g, rows: g.rows.filter((r) => r.kind === kind) }))
      .filter((g) => g.rows.length > 0),
    [groups, kind],
  );
  const allIds = view.flatMap((g) => g.rows.map((r) => r.id));
  const shownN = allIds.filter((id) => !hidden.has(id)).length;
  const counts = useMemo(() => {
    const n: Record<MenuKind, number> = { image: 0, video: 0, audio: 0 };
    for (const g of groups) for (const r of g.rows) {
      if (r.kind === "image" || r.kind === "video" || r.kind === "audio") n[r.kind] += 1;
    }
    return n;
  }, [groups]);

  return (
    <div className="ws-card en-pref">
      <span className="ws-mlabel">MODELS IN THE MENUS</span>
      <p className="en-pref-lead">
        Tick what that menu should list. Untick an API key to drop every model
        of this kind that key would add. A model already chosen on a project
        stays selected until you pick another.
      </p>
      <div className="en-pick-kinds" role="tablist" aria-label="Which menu">
        {KINDS.map((k) => (
          <button key={k} type="button" role="tab" aria-selected={kind === k}
                  className={kind === k ? "on" : ""}
                  onClick={() => setKind(k)}>
            {KIND_LABEL[k]}
            <span>{counts[k]}</span>
          </button>
        ))}
      </div>
      <div className="en-pick-tools">
        <span>{shownN} of {allIds.length} shown</span>
        <button type="button" className="ws-link" disabled={!allIds.length}
                onClick={() => setShown(allIds, true)}>
          Show all
        </button>
        <button type="button" className="ws-link" disabled={!allIds.length}
                onClick={() => setShown(allIds, false)}>
          Hide all
        </button>
      </div>
      <div className="en-pick">
        {view.map((g) => {
          const ids = g.rows.map((r) => r.id);
          const n = ids.filter((id) => !hidden.has(id)).length;
          return (
            <section key={g.id} className="en-pick-group">
              <label className="en-pick-head">
                <GroupTick ids={ids} hidden={hidden} />
                <span className="en-pick-name">{g.label}</span>
                {g.apiKey && <span className="en-pick-key">API key</span>}
                <span className="en-pick-count">{n} of {ids.length}</span>
              </label>
              {g.rows.map((r) => (
                <label key={r.id} className={"en-pick-row" + (hidden.has(r.id) ? " off" : "")}>
                  <input type="checkbox" checked={!hidden.has(r.id)}
                         onChange={(e) => setShown([r.id], e.target.checked)} />
                  <span className="en-pick-name">{r.name}</span>
                  {r.custom && (
                    <button type="button" className="ws-link en-pick-remove" title="Remove this model"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              removeCustomModel(r.id);
                            }}>
                      <Trash2 size={11} />
                    </button>
                  )}
                </label>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

export default function PreferencesSection() {
  const { config } = useByok();
  const [catalog, setCatalog] = useState<ModelCatalogRow[] | null>(null);
  useEffect(() => { void loadCatalog().then(setCatalog).catch(() => setCatalog([])); }, []);
  const providers = useMemo(() => visibleProviders(), []);
  const groups = useMemo(() => {
    const cli = [
      grokCliRow(GROK_CLI_IMAGE_ID), grokCliRow(GROK_CLI_VIDEO_ID),
      klingMcpRow(KLING_MCP_IMAGE), klingMcpRow(KLING_MCP_VIDEO), klingMcpRow(KLING_MCP_FLASH),
    ].filter((r): r is ModelCatalogRow => !!r);
    const custom = config.custom.map(customRow);
    return pickerGroups(catalog ?? [], [...cli, ...custom], providers);
  }, [catalog, config.custom, providers]);

  return (
    <div className="en-prefs">
      <ThemeCard />
      <AssetStorageCard />
      <McpCard />
      {catalog && <ModelMenus groups={groups} />}
    </div>
  );
}
