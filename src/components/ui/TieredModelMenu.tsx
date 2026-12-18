// The model list, grouped by WHERE IT RUNS — one implementation, five surfaces.
//
// GenComposer grew this because a flat list could not say the one thing you
// need first: whether a pick costs GPU time on the shared pod, nothing at all
// on this machine, or money per render at a provider. Everywhere else kept its
// own flat dropdown — ProjectSettingsModal's `ModelPicker`, ContextPanel's
// `ModelPickerDropdown`, and the two panel modals — so the same catalog read
// four different ways, and only one of them told you a row was hosted.
//
// The tier is DERIVED (`tierOf`), never stored: `model_catalog.provider ===
// "local"` has meant the studio's POD since before the desktop app existed, so
// the id is what separates a local pick from a cloud one. See localModels.ts.
import React from "react";
import { AudioWaveform, Bot, Brain, Brush, ChartNoAxesColumn, Check, Cloud, Download, Film, Gem,
         KeyRound, Laptop, Palette, Sparkles, Sprout, Wind, Zap } from "lucide-react";
import { usePickerDetail } from "../../hooks/usePickerDetail";
import BrandIcon from "./BrandIcon";
import { brandForModel } from "../../lib/brands";
import { groupAndSortModels } from "../../lib/modelSort";
import { ENGINE_ROWS_META, TIER_META, TIER_ORDER, isEngineRow, tierOf, qualityTiers, rowBlocked,
         QUALITY_TIERS, type ModelTier, type Quality, type RowBlock } from "../../lib/localModels";
// Re-exported so the three components importing it from here are untouched by
// the move — it is pure logic and lives beside `tierOf`, which it reads.
export { rowBlocked };
import type { ModelCatalogRow } from "../../lib/db/types";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import "../../styles/qs-tools.css";

// Re-exported so a caller needs one import for the menu and its knob.
export { qualityTiers, QUALITY_TIERS, type Quality } from "../../lib/localModels";

/** Kept distinct per tier for anything that still colours by tier. The
 *  redesign's picker does NOT — its groups are told apart by their headers
 *  (icon + words), and every header icon is ink2 (board "Pickers"). */
export const TIER_TINT: Record<ModelTier, string> = {
  local: "#7FD1A0", byok: "#F2C14E", cloud: "#7CC4FF",
};

/** The group headers as the redesign words them (board "Pickers"). The
 *  long-form `TIER_META` (where / blurb) still rides along as the header's
 *  tooltip, so nothing it says is lost — it just stops being a paragraph in a
 *  260px menu. Exported for BackendMenu and the wizard's pickers, so every
 *  picker in the app heads its groups with the same three phrases. */
export const PICKER_TIER: Record<ModelTier, { label: string; cost: string }> = {
  local: { label: "This computer", cost: "Free" },
  byok: { label: "Your API keys", cost: "Billed by the provider" },
  cloud: { label: "Needs a key", cost: "Add a key" },
};

/** Local weights that are not downloaded yet (`isEngineRow`). Their own group:
 *  under "Needs a key" they told a first-time user to paste a key for a model
 *  no key can run. */
const PICKER_ENGINE = { label: "Local models to download", cost: "Free" };

/** The header glyph: laptop / key / cloud (a hosted model no key here reaches), in the surrounding ink. Distinct
 *  shapes, one colour — the board tells the groups apart by shape and words. */
export function TierIcon({ tier, size = 14 }: { tier: ModelTier | null; size?: number }) {
  if (!tier) return <Sparkles size={size} />;
  const C = tier === "local" ? Laptop : tier === "byok" ? KeyRound : Cloud;
  return <C size={size} strokeWidth={1.6} style={{ flex: "none" }} />;
}

/** A picker group header (board "Pickers"): icon, label, the cost on the
 *  right. Shared so BackendMenu's groups read exactly like the model menu's. */
export function PickerTierHead({ tier, cost, icon }: {
  tier: ModelTier; cost?: React.ReactNode; icon?: React.ReactNode;
}) {
  return (
    <div className="qs-ptier" title={`${TIER_META[tier].label}: ${TIER_META[tier].blurb}`}>
      {icon ?? <TierIcon tier={tier} />}
      <b>{PICKER_TIER[tier].label}</b>
      <em>{cost ?? PICKER_TIER[tier].cost}</em>
    </div>
  );
}

function EngineRowsHead() {
  return (
    <div className="qs-ptier" title={`${ENGINE_ROWS_META.label}: ${ENGINE_ROWS_META.blurb}`}>
      <Download size={14} strokeWidth={1.6} style={{ flex: "none" }} />
      <b>{PICKER_ENGINE.label}</b>
      <em>{PICKER_ENGINE.cost}</em>
    </div>
  );
}

/** One glyph per model FAMILY — the tile a row is
 *  recognised by at a glance, the way a model gallery shows a maker's mark.
 *  Keyed by family prefix so a new size of an existing family needs nothing. */
const GLYPHS: [string, typeof Sparkles][] = [
  ["minimax-h3", AudioWaveform], ["seedance", ChartNoAxesColumn], ["wan", Wind],
  ["ltx", Film], ["gemini", Gem], ["openai", Bot], ["krea", Palette],
  ["flux", Zap], ["qwen", Sparkles], ["sensenova", Brain], ["anima", Brush],
  ["seedream", Sprout],
];
export function modelGlyph(m: ModelCatalogRow) {
  const fam = (m.family ?? "").toLowerCase();
  return GLYPHS.find(([k]) => fam.startsWith(k))?.[1] ?? Sparkles;
}

/** Two or three plain chips under a model's name — what a non-technical person
 *  picks on: how big, how long, whether it edits. No mode codes, no LoRA count. */
export function modelChips(m: ModelCatalogRow): string[] {
  const out: string[] = [];
  const sizes = m.sizes ?? [];
  const top = sizes[sizes.length - 1]?.label;
  if (top) out.push(top);
  if (m.kind === "video" && m.max_seconds) out.push(`up to ${m.max_seconds}s`);
  const modes = m.modes ?? [];
  if (m.kind === "image" && modes.includes("edit")) out.push("edits images");
  const refs = Number(m.capabilities?.multiRef ?? 0);
  if (refs > 1) out.push(`${refs} references`);
  if (m.kind === "video" && modes.includes("flf")) out.push("start + end frame");
  return out.slice(0, 3);
}

/** What a row is, in one line, when nothing is wrong with it: the technical
 *  line, or the plain chips when the picker is set to the simple view. */
function describe(m: ModelCatalogRow, clean: boolean): string {
  if (clean) {
    const t = modelChips(m).join(" · ");
    return t ? t[0].toUpperCase() + t.slice(1) : t;
  }
  const refs = Number(m.capabilities?.multiRef ?? 0);
  const loras = Object.keys((m.capabilities?.styleLoras ?? {}) as object).length;
  // WHICH WEIGHTS, when they are not the ones the map names. `apply_rungs`
  // lets a machine holding Klein 4B at Q4_K_M satisfy an entry declaring the
  // fp8 — which is the point — but a row reading "on this machine" over a
  // substitution nobody was told about is the failure this codebase names more
  // than any other. Absent for every row rendering on its declared rung.
  const rung = (m.capabilities as { desktopRung?: string } | undefined)?.desktopRung;
  return [
    (m.modes ?? []).join(" · ") || null,
    rung ? `on your ${rung}` : null,
    refs ? `up to ${refs} references` : null,
    loras ? `${loras} LoRA${loras === 1 ? "" : "s"}` : null,
    m.capabilities?.vramGb ? `~${m.capabilities.vramGb}GB` : null,
    // NO PRICE. `pricing` is still on the row and still books the ledger the
    // Costs page reads — it stops being a thing every picker puts under a name.
  ].filter(Boolean).join(" · ") || m.provider;
}

/** Vendor names as people write them, for "Add your OpenAI key". */
const VENDOR: Record<string, string> = {
  openai: "OpenAI", google: "Google", anthropic: "Anthropic", fal: "fal",
  alibaba: "Alibaba", elevenlabs: "ElevenLabs", fish: "Fish Audio", minimax: "MiniMax",
  atlas: "Atlas Cloud", atlascloud: "Atlas Cloud",
};
/** A refusal as a sentence: capitalised, vendor named properly, no trailing
 *  download size when the row's own button already carries it. */
export function refusalLine(why: string, dropSize = false): string {
  let t = why.replace(/\b(add your )(\w+)( key)/i,
    (_, a: string, v: string, b: string) => a + (VENDOR[v.toLowerCase()] ?? v) + b);
  if (dropSize) t = t.replace(/\s*·\s*from\s+[\d.]+\s*GB$/i, "");
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

/** The right-hand label of a refused row whose fix the user can perform —
 *  the board's "Add key" and "Get, 9 GB". Null when there is nothing to do. */
export function fixLabel(fix: string | undefined, why: string): string | null {
  if (!fix) return null;
  if (fix === "keys") return "Add key";
  if (fix === "models") {
    const gb = /([\d.]+)\s*GB/i.exec(why)?.[1];
    return gb ? `Get, ${Number(gb) >= 10 ? Math.round(Number(gb)) : gb} GB` : "Get";
  }
  return "Set up";
}

/** The maker's logo in the 28px tile, or a family glyph where the studio has
 *  no logo for it (a community finetune) rather than a wrong company's mark. */
export function ModelTile({ m, size = 18 }: { m: ModelCatalogRow; size?: number }) {
  const brand = brandForModel(m);
  const G = modelGlyph(m);
  return (
    <span className="qs-tile" aria-hidden="true">
      {brand ? <BrandIcon brand={brand} size={size} /> : <G size={size - 2} strokeWidth={1.6} />}
    </span>
  );
}

/**
 * The grouped rows themselves, for use inside any Dropdown/menu body.
 *
 * Deliberately NOT a Dropdown: the callers differ entirely in their trigger (a
 * ghost button, a settings row, a compact pill) and wrapping one here would
 * mean props to un-style it again. They own the trigger; this owns the list.
 *
 * Board "Pickers": groups by where a model runs (This computer / local models
 * to download / Your API keys / Needs a key), 46px rows with the maker's logo in a 28px tile, the model name, one
 * line of note in ink3, and a state at the right — a marigold tick on the
 * chosen row, "Add key" / "Get, 9 GB" where the user can fix a refusal. A
 * footer under a hairline carries the quality control and the caller's notes.
 */
export default function TieredModelMenu({
  models, value, onPick, close, children, icon, noteFor, quality, onQuality,
  refuse,
}: {
  models: ModelCatalogRow[];
  value: string | null | undefined;
  onPick: (id: string) => void;
  /** the Dropdown's close callback — a pick should shut the menu */
  close?: () => void;
  /** trailing content (engine states, hints) rendered in the footer */
  children?: React.ReactNode;
  icon?: (tier: ModelTier) => React.ReactNode;
  /** Extra per-row detail appended to the note — how a caller keeps its own
   *  affordance (PanelRegenModal's "drew this one") without a second menu. */
  noteFor?: (m: ModelCatalogRow) => string | null | undefined;
  /** Render quality for the rows that expose one. Omit onQuality to hide the
   *  control entirely — a knob that cannot change the render is worse than no
   *  knob, the same rule the negative prompt follows. */
  quality?: Quality | null;
  onQuality?: (q: Quality) => void;
  /**
   * The CALLER's own refusal, for a row that is fine in general and wrong for
   * what this picker sets — the scene editor's video model, where a hosted
   * row can render a clip and cannot render a storyboard block. It outranks
   * `rowBlocked`, because the fix that one would offer ("add your key") cannot
   * make the row usable here. The row stays listed, greyed, with the sentence.
   */
  refuse?: (m: ModelCatalogRow) => string | null | undefined;
}) {
  const ws = useWorkspaceStore();
  // The simple view drops hosted rows nothing here can run and says the rest
  // in plain words; the full view keeps the technical line.
  const clean = usePickerDetail() === "simple";
  const isTtsList = models.length > 0 && models.every((m) => m.modes?.includes("tts"));
  const sorted = (rows: ModelCatalogRow[]) =>
    groupAndSortModels(rows, isTtsList ? { mode: "tts" } : undefined);
  // LOCAL WEIGHTS THAT ARE NOT DOWNLOADED GET THEIR OWN HEADING, after "This
  // computer" and before anything that needs a key (`isEngineRow`).
  type Group = { tier: ModelTier; key: string; rows: ModelCatalogRow[] };
  const grouped: Group[] = [];
  for (const t of TIER_ORDER) {
    const rows = models.filter((m) => tierOf(m) === t && !isEngineRow(m)
      && !(clean && t === "cloud" && m.id !== value
           && (!m.enabled || !!m.capabilities?.blocked)));
    if (rows.length) grouped.push({ tier: t, key: t, rows: sorted(rows) });
    if (t === "local") {
      const engineRows = models.filter((m) => isEngineRow(m));
      if (engineRows.length) grouped.push({ tier: "local", key: "engine", rows: sorted(engineRows) });
    }
  }

  const blockOf = (m: ModelCatalogRow): RowBlock | null => {
    const refused = refuse?.(m);
    return refused ? { why: refused } : rowBlocked(m);
  };

  // THE QUALITY CONTROL lives in the footer (board "Pickers": "Quality  Low |
  // Medium | High"), and it is one value for the whole menu — so it is shown
  // whenever a row that could use it is pickable, with the chosen row's own
  // tiers when it has them. A knob that changes nothing is hidden.
  const chosen = models.find((m) => m.id === value) ?? null;
  const chosenTiers = chosen && !blockOf(chosen) ? qualityTiers(chosen) : [];
  const anyTiers = !!onQuality && models.some((m) => !blockOf(m) && qualityTiers(m).length > 0);
  const tiers: readonly Quality[] = !onQuality ? [] : chosenTiers.length ? chosenTiers
    : anyTiers ? QUALITY_TIERS : [];
  const q = quality ?? "low";
  const hasFoot = tiers.length > 0 || React.Children.toArray(children).some(Boolean);

  const act = (m: ModelCatalogRow, blocked: RowBlock | null) => {
    if (blocked?.fix) {
      // Every fix is a tab of the engine window, named by the sentence.
      // Dispatching on the value keeps a new fix from becoming a dead click.
      close?.();
      ws.openModal({ kind: "engine", tab: blocked.fix });
      return;
    }
    if (blocked) return;
    close?.(); onPick(m.id);
  };

  return (
    <>
      {grouped.map((g) => (
        <React.Fragment key={g.key}>
          {g.key === "engine"
            ? <EngineRowsHead />
            : <PickerTierHead tier={g.tier} icon={icon ? icon(g.tier) : undefined} />}
          {g.rows.map((m) => {
            const blocked = blockOf(m);
            const on = m.id === value;
            const label = blocked ? fixLabel(blocked.fix, blocked.why) : null;
            // A download's row says what the model IS, and the button says
            // what getting it costs (board: "Qwen3-TTS · Licensed for
            // commercial work · Get, 9 GB"). Every other refusal says what is
            // wrong — one sentence, not the caller's note beside it.
            const base = describe(m, clean);
            const note = !blocked
              ? [base, noteFor?.(m)].filter(Boolean).join(" · ")
              : blocked.fix === "models" && base
                ? base
                : refusalLine(blocked.why, !!label);
            const full = blocked ? refusalLine(blocked.why) : note;
            return (
              <button key={m.id} role="option" aria-selected={on}
                      // Board: a row waiting on YOUR key reads quieter (name in
                      // ink2); a download or a hardware refusal keeps its name
                      // in ink and says why underneath.
                      className={"ws-menu-row qs-prow" + (on ? " on" : "")
                        + (blocked?.fix === "keys" ? " off" : "")}
                      // A row whose fix is the USER'S own stays clickable and
                      // goes to the screen that performs it. Disabling it would
                      // make "add your key" a sentence with nowhere to go.
                      disabled={!!blocked && !blocked.fix}
                      title={full ? `${m.display_name} — ${full}` : m.display_name}
                      onClick={() => act(m, blocked)}>
                <ModelTile m={m} />
                <span className="qs-ptext">
                  <span className="qs-pname">{m.display_name}</span>
                  {note && <span className="qs-pnote">{note}</span>}
                </span>
                {label && <span className="qs-pact">{label}</span>}
                {on && !label && <span className="qs-pcheck"><Check size={16} strokeWidth={2} /></span>}
              </button>
            );
          })}
        </React.Fragment>
      ))}
      {hasFoot && (
        <div className="qs-pfoot">
          {tiers.length > 0 && (
            <>
              <div className="qs-pfrow">
                <span>Quality</span>
                <div className="qs-seg sm" role="group" aria-label="Quality">
                  {tiers.map((t) => (
                    <button key={t} type="button" aria-pressed={t === q}
                            onClick={(e) => { e.stopPropagation(); onQuality?.(t); }}>
                      {t[0].toUpperCase() + t.slice(1)}
                    </button>
                  ))}
                </div>
              </div>
              {!chosenTiers.length && (
                <span className="qs-cap">Applies to the models that offer it.</span>
              )}
            </>
          )}
          {children}
        </div>
      )}
    </>
  );
}
