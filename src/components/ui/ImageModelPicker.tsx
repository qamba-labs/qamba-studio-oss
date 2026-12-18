// One image-model picker, shared by every surface that spends GPU time on a
// still. Defaults come from the project; the choice is per-generation.
//
// It also warns when the pick cannot do the job asked of it: image_gen swaps a
// reference-incapable model for one that can take references, which is correct
// (anchors beat preference) but reads as the app ignoring your setting unless
// it is said out loud beforehand.
//
// LoRAs ride along here because they are a property of the model, not of the
// prompt: the catalog row lists which keys a model has installed
// (capabilities.styleLoras), the worker maps each key to a file through
// model_map's style_loras. Filenames never reach the browser.
//
// They are a STACK. One slot was wrong for how these models are actually used —
// a checkpoint's companion LoRA plus a concept LoRA plus a style LoRA is the
// ordinary case, and picking a second silently replaced the first. Each entry
// carries its own strength, because that is the only control you have over how
// two adapters share a model.
import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Plus, X } from "lucide-react";
import Dropdown from "./Dropdown";
import TieredModelMenu, { ModelTile, qualityTiers, type Quality } from "./TieredModelMenu";
import "../../styles/qs-tools.css";
import type { LoraPick } from "../../lib/projectSettings";
import type { ModelCatalogRow } from "../../lib/db/types";

export const refCapacity = (m: ModelCatalogRow | null | undefined) => {
  const c = (m?.capabilities ?? {}) as { refs?: number; multiRef?: number };
  return Number(c.refs ?? c.multiRef ?? 0);
};

/** How many adapters this model will accept at once. Stacking is cheap in VRAM
 *  but not free in coherence, so the catalog gets to set a ceiling. */
export const loraCapacity = (m: ModelCatalogRow | null | undefined) =>
  Number((m?.capabilities as { maxLoras?: number } | undefined)?.maxLoras ?? 3);

/** Does this model actually EVALUATE a negative prompt?
 *
 *  Almost nothing local here does, which is why the control is gated rather
 *  than always shown: every Krea 2 entry is distilled at cfg 1.0, where the
 *  negative branch is never evaluated and the builder feeds a
 *  ConditioningZeroOut; H3 samples through BasicGuider and has no negative
 *  branch at all; the flow models have none either. Anima is the exception —
 *  30-odd steps at cfg 4, so a second CLIPTextEncode is genuinely sampled
 *  against. Offering the field on anything else would be a control that
 *  provably cannot change the picture. */
export const takesNegative = (m: ModelCatalogRow | null | undefined) =>
  Boolean((m?.capabilities as { negativePrompt?: unknown } | undefined)?.negativePrompt);

/** What the worker applies when the field is left EMPTY — model_map's own
 *  `negative` for this entry.
 *
 *  The browser cannot read model_map (`local_files` is withheld from
 *  non-admins), so the catalog carries a copy of the string for display only.
 *  It exists so the placeholder can tell the truth: an empty box is not "no
 *  negative prompt", it is this one. Absent → say nothing rather than imply
 *  the render goes out clean. */
export const defaultNegative = (m: ModelCatalogRow | null | undefined): string => {
  const v = (m?.capabilities as { defaultNegative?: unknown } | undefined)?.defaultNegative;
  return typeof v === "string" ? v : "";
};

/** Can this model render a SECOND, higher-resolution refinement pass?
 *
 *  Same gating rule as `takesNegative`: the control appears only where it can
 *  change the render. Derived from model_map's own `refine` recipe by
 *  `scripts/gen_model_catalog.py`, never hand-written per row — `resolve()`
 *  RAISES on a model with no recipe, so a toggle offered anywhere else is a
 *  button that fails the job.
 *
 *  It is deliberately not a model of its own. Refinement is orthogonal to
 *  checkpoint, style and step-distillation alike, so a twin of each H3 row is
 *  twelve near-identical picker entries — the same explosion `styleLoras`
 *  exists to avoid. Same shape as `motion_ctx`: a render parameter carried on
 *  the block. */
export const takesRefine = (m: ModelCatalogRow | null | undefined) =>
  Boolean((m?.capabilities as { refine?: unknown } | undefined)?.refine);

/** Can this model split ONE schedule and run the low-sigma tail at reduced
 *  adapter strength (`split_pass`)? Same derivation and the same gating rule
 *  as `takesRefine` — `resolve()` raises on a model with no recipe. */
export const takesSplitPass = (m: ModelCatalogRow | null | undefined) =>
  Boolean((m?.capabilities as { splitPass?: unknown } | undefined)?.splitPass);

/** The factor a split pass's tail applies to an adapter nobody gave a tail
 *  strength of its own — worker/resolve.py's `SPLIT_PASS_DEFAULTS.lora_scale`
 *  (pinned by a test that reads it there). Shown so the slider starts where
 *  the render would have been anyway. */
export const SPLIT_TAIL_SCALE = 0.65;

export type LoraDef = {
  key: string; label: string; hint?: string; trigger?: string;
  /** where the slider starts for this adapter — not every LoRA wants 1.0.
   *  Lenovo UltraReal's own range on a turbo checkpoint is 1.2-2.0. */
  strength?: number;
  /** Set when some of this adapter's tensors cannot be applied to the model and
   *  ComfyUI skips them. It still works — the rest of the LoRA loads — but the
   *  render logs a wall of `ERROR lora …` that reads like a failed job, and
   *  worse, it buries a real one. Saying so on the row is the difference
   *  between "expected" and "something is broken". */
  partial?: string;
  /** The weight range the AUTHOR states for this adapter (parsed from their
   *  own text at import — never an AI guess). Drawn as a band on the slider;
   *  a value outside it is allowed, and says so. */
  range?: { min: number; max: number };
  /** `false` when nothing will put the trigger into the prompt for you — a
   *  hub LoRA rendered on this machine, whose prompt is sent as written.
   *  Absent: the studio places it (the pod's image path prepends it, and an
   *  H3 render places `lora_triggers` inside the description). */
  triggerPlaced?: false;
};

/** Ceiling of the strength slider. 1.4 was too low to express what some LoRAs
 *  are documented to need; 2.0 covers every adapter shipped here. */
const MAX_STRENGTH = 2;

/** Copy for keys whose catalog row predates the object form. Unknown keys fall
 *  back to the key itself, so adding one to model_map + the catalog needs no
 *  frontend change. */
const LORA_COPY: Record<string, { label: string; hint: string }> = {
  shinkai: { label: "Shinkai", hint: "Makoto Shinkai colour, light and cloud rendering." },
};

export const styleLoras = (m: ModelCatalogRow | null | undefined): LoraDef[] => {
  const raw = (m?.capabilities as { styleLoras?: unknown } | undefined)?.styleLoras;
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => {
    const o = (typeof v === "object" && v ? v : {}) as
      { key?: string; label?: string; hint?: string; trigger?: string;
        strength?: number; partial?: string; range?: { min?: unknown; max?: unknown };
        triggerPlaced?: unknown };
    const key = typeof v === "string" ? v : String(o.key ?? "");
    if (!key) return null;
    const copy = LORA_COPY[key];
    const min = Number(o.range?.min), max = Number(o.range?.max);
    return {
      key,
      label: o.label || copy?.label || key,
      hint: o.hint || copy?.hint,
      trigger: o.trigger,
      strength: typeof o.strength === "number" ? o.strength : undefined,
      partial: o.partial,
      ...(Number.isFinite(min) && Number.isFinite(max) && min < max ? { range: { min, max } } : {}),
      ...(o.triggerPlaced === false ? { triggerPlaced: false as const } : {}),
    };
  }).filter(Boolean) as LoraDef[];
};

/** Drop any pick the model doesn't declare — switching models must not carry a
 *  LoRA that isn't installed for the new one into the job payload. */
export const validLoras = (m: ModelCatalogRow | null | undefined, picks: LoraPick[]): LoraPick[] => {
  const have = new Set(styleLoras(m).map((l) => l.key));
  return (picks ?? []).filter((p) => have.has(p.key)).slice(0, loraCapacity(m));
};

/** The LoRA stack editor on its own — settings panels want it without a model
 *  dropdown above it. */
/** Where a strength sits along the slider's track, 0..100. */
const trackPct = (v: number) =>
  Math.max(0, Math.min(100, ((v - 0.1) / (MAX_STRENGTH - 0.1)) * 100));

export function LoraStack({
  model, value, onChange, compact = false, tail = false,
}: {
  model: ModelCatalogRow | null | undefined;
  value: LoraPick[];
  onChange: (v: LoraPick[]) => void;
  compact?: boolean;
  /** the render will run a split pass: offer each pick its own tail strength.
   *  Only a caller that sends `split_pass` may set this — a control whose
   *  value no render reads is worse than none. */
  tail?: boolean;
}) {
  const available = styleLoras(model);
  const max = loraCapacity(model);
  const picks = value ?? [];

  // Backstop for callers that keep the picker mounted (the bible/scene modals
  // render it inline): drop picks the newly chosen model doesn't have. Callers
  // whose picker lives inside a menu must prune at the model change themselves
  // — this effect cannot run while the menu is shut. Either way `validLoras`
  // runs again at submit, so an invalid key can never reach a job payload.
  const lastModel = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const id = model?.id ?? null;
    const prev = lastModel.current;
    lastModel.current = id;
    if (prev === undefined || prev === id) return;   // first render / no change
    const kept = validLoras(model, picks);
    if (kept.length !== picks.length) onChange(kept);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model?.id]);

  if (!available.length) return null;
  const byKey = new Map(available.map((l) => [l.key, l]));
  const unused = available.filter((l) => !picks.some((p) => p.key === l.key));

  const set = (key: string, patch: Partial<LoraPick>) =>
    onChange(picks.map((p) => (p.key === key ? { ...p, ...patch } : p)));

  // Board "EditAdvanced": "Style add-ons (LoRAs)" with Add at the right, one
  // row per adapter — name, a 4px fader (filled to the value, 14px knob), the
  // number. The add menu is the same Dropdown every picker uses; its trigger
  // is the header's Add rather than a full-width button.
  const addMenu = unused.length > 0 && picks.length < max;
  return (
    <div className="qs-lora">
      <div className="qs-lorahead">
        <span className="t">Style add-ons (LoRAs)</span>
        <span className="num c">{picks.length} of {max}</span>
        <span style={{ flex: 1 }} />
        {picks.length > 0 && (
          <button type="button" className="qs-loratext" onClick={() => onChange([])}
                  title="Remove every add-on">
            Clear
          </button>
        )}
        {addMenu && (
          <Dropdown width={300} align="right"
            trigger={({ toggle }) => (
              <button type="button" className="qs-loratext" onClick={toggle}
                      aria-label="Add a LoRA">
                <Plus size={13} />Add
              </button>
            )}>
            {(close) => (
              <>
                <div className="ws-menu-label">Installed for {model?.display_name ?? "this model"}</div>
                {unused.map((l) => (
                  // title carries the untruncated guidance — the row clamps it
                  // to two lines so a twelve-adapter list stays scannable.
                  <button type="button" key={l.key} className="ws-menu-row ws-lorapick"
                          title={[l.hint, l.partial && `Partial: ${l.partial}`]
                            .filter(Boolean).join("\n\n") || l.label}
                          onClick={() => {
                            close();
                            onChange([...picks, { key: l.key, strength: l.strength ?? 1 }]);
                          }}>
                    <span className="top">
                      <span className="nm">{l.label}</span>
                      {/* a non-default starting strength is a decision the
                          author made for you; say so up front */}
                      {l.strength != null && l.strength !== 1 && (
                        <span className="str num">{l.strength}</span>
                      )}
                      {l.trigger && <span className="trig">{l.trigger}</span>}
                      {/* the render logs `ERROR lora …` and still succeeds —
                          without this the log reads like a broken job */}
                      {l.partial && <span className="part">Partial</span>}
                    </span>
                    {l.hint && <span className="hint">{l.hint}</span>}
                  </button>
                ))}
              </>
            )}
          </Dropdown>
        )}
      </div>

      {picks.map((p) => {
        const def = byKey.get(p.key);
        const range = def?.range;
        // Outside the author's range is allowed — authors are not always right
        // about someone else's checkpoint — and it says so rather than
        // clamping, the way a value past a fader's unity mark would.
        const out = !!range && (p.strength < range.min || p.strength > range.max);
        const tailValue = p.stage2 ?? Math.round(p.strength * SPLIT_TAIL_SCALE * 100) / 100;
        return (
          <React.Fragment key={p.key}>
            <div className="ws-lorarow qs-lorarow">
              <span className="k" title={def?.hint}>{def?.label ?? p.key}</span>
              <span className="lb">
                <input type="range" min={0.1} max={MAX_STRENGTH} step={0.05} value={p.strength}
                       className="qs-fader"
                       style={{ "--pct": `${trackPct(p.strength)}%` } as React.CSSProperties}
                       aria-label={`${def?.label ?? p.key} strength`}
                       title={`${def?.label ?? p.key} strength`
                         + (range ? ` · the author suggests ${range.min}–${range.max}` : "")}
                       onChange={(e) => set(p.key, { strength: +e.target.value })} />
                {range && (
                  <span className="band-track" title={`the author suggests ${range.min}–${range.max}`}>
                    <span className="band" style={{
                      left: `${trackPct(range.min)}%`,
                      width: `${Math.max(1.5, trackPct(range.max) - trackPct(range.min))}%`,
                    }} />
                  </span>
                )}
              </span>
              <span className={"num v" + (out ? " out" : "")}
                    title={out ? `outside the author's ${range!.min}–${range!.max}` : undefined}>
                {p.strength.toFixed(2)}
              </span>
              <button type="button" className="qs-ico sm" title="Remove this LoRA"
                      aria-label={`Remove ${def?.label ?? p.key}`}
                      onClick={() => onChange(picks.filter((x) => x.key !== p.key))}>
                <X size={13} />
              </button>
            </div>
            {/* The split pass's TAIL: this adapter's strength over the low
                sigmas, where a motion adapter smears detail if left strong.
                "Auto" is the recipe's one factor for every adapter. */}
            {tail && (
              <div className="ws-loratail qs-loratail">
                <span className="k2">Tail</span>
                <input type="range" min={0} max={MAX_STRENGTH} step={0.05} value={tailValue}
                       className="qs-fader"
                       style={{ "--pct": `${Math.max(0, Math.min(100, (tailValue / MAX_STRENGTH) * 100))}%` } as React.CSSProperties}
                       aria-label={`${def?.label ?? p.key} tail strength`}
                       title={`${def?.label ?? p.key} strength in the split pass's low-sigma tail`}
                       onChange={(e) => set(p.key, { stage2: +e.target.value })} />
                <span className="num v">{tailValue.toFixed(2)}</span>
                {p.stage2 != null ? (
                  <button type="button" className="qs-loratext"
                          title={`back to the recipe: ${SPLIT_TAIL_SCALE}× the strength above`}
                          onClick={() => set(p.key, { stage2: undefined })}>
                    Auto
                  </button>
                ) : (
                  <span className="auto" title={`${SPLIT_TAIL_SCALE}× the strength above`}>Auto</span>
                )}
              </div>
            )}
          </React.Fragment>
        );
      })}

      <TriggerNote defs={picks.map((p) => byKey.get(p.key)).filter((d): d is LoraDef => !!d?.trigger)} />
    </div>
  );
}

/**
 * What happens to the picked adapters' trigger words — which depends on where
 * the render runs, and the note used to say one thing for both. The studio's
 * own renders PLACE a catalogued trigger (the image path prepends it; an H3
 * render puts `lora_triggers` inside the description). A hub LoRA on this
 * machine is sent the prompt exactly as written, so nothing adds its token —
 * and a note promising otherwise is how an adapter "does nothing".
 */
function TriggerNote({ defs }: { defs: LoraDef[] }) {
  const placed = defs.filter((d) => d.triggerPlaced !== false);
  const manual = defs.filter((d) => d.triggerPlaced === false);
  const style: React.CSSProperties = { fontSize: 12, lineHeight: 1.45, color: "var(--ink3)" };
  const one = (n: number, a: string, b: string) => (n === 1 ? a : b);
  return (
    <>
      {placed.length > 0 && (
        <div className="qs-loranote" style={style}>
          Trigger word{one(placed.length, "", "s")} {placed.map((d) => d.trigger).join(", ")}
          {" "}— added to the prompt for you if yours doesn't have {one(placed.length, "it", "them")}.
        </div>
      )}
      {manual.length > 0 && (
        <div className="qs-loranote" style={{ ...style, color: "var(--ink2)" }}>
          Say {manual.map((d) => `"${d.trigger}"`).join(", ")} in your prompt — a downloaded
          LoRA gets the prompt exactly as written, so nothing adds {one(manual.length, "it", "them")} for you.
        </div>
      )}
    </>
  );
}

export default function ImageModelPicker({
  models, value, onPick, withRefs = false, width = 330, compact = false,
  loras, onLoras, quality, onQuality,
}: {
  models: ModelCatalogRow[];
  value: string | null;
  onPick: (id: string) => void;
  /** true when this generation will carry reference images */
  withRefs?: boolean;
  width?: number;
  compact?: boolean;
  /** the LoRA stack for this generation. Omit onLoras to hide the control. */
  loras?: LoraPick[];
  onLoras?: (v: LoraPick[]) => void;
  /** Render quality, for the hosted rows that expose one. Omit onQuality to
   *  hide the control — the knob only exists where it changes the render. */
  quality?: Quality | null;
  onQuality?: (q: Quality) => void;
}) {
  const model = models.find((m) => m.id === value) ?? null;
  const substitutes = withRefs && refCapacity(model) === 0 && models.some((m) => refCapacity(m) > 0);
  const picks = loras ?? [];
  const [why, setWhy] = useState(false);

  return (
    <>
      <Dropdown width={width}
        trigger={({ toggle }) => (
          // Board "Pickers": the maker's logo, the model, a chevron — on a
          // 34px raise chip, full width where it sits in a settings column.
          <button type="button" className={"qs-ptrigger block" + (compact ? " compact" : "")}
                  onClick={toggle} title="Image model for this generation"
                  aria-haspopup="listbox">
            {model && <ModelTile m={model} size={16} />}
            <span className="v">
              {model?.display_name ?? value ?? "…"}
              {onQuality && quality && qualityTiers(model).length > 0 && (
                <span style={{ color: "var(--ink3)" }}> · {quality[0].toUpperCase() + quality.slice(1)}</span>
              )}
              {picks.length > 0 && (
                <span style={{ color: "var(--ink3)" }}> · {picks.length} LoRA{picks.length === 1 ? "" : "s"}</span>
              )}
            </span>
            <ChevronDown size={14} style={{ color: "var(--ink2)" }} />
          </button>
        )}>
        {(close) => (
          <>
            {/* Grouped by where it runs — the same menu the library uses, so
                a hosted row reads as hosted on every surface. */}
            <TieredModelMenu models={models} value={value} close={close} onPick={onPick}
                             quality={quality} onQuality={onQuality} />
            <div className="ws-menu-empty" style={{ fontSize: 11 }}>
              Default comes from Style &amp; models; picking here is for this shot only.
            </div>
          </>
        )}
      </Dropdown>

      {onLoras && <LoraStack model={model} value={picks} onChange={onLoras} compact={compact} />}

      {/* One line, with the reasoning on demand: the paragraph this replaces
          said the same thing on every render of every picker, so it stopped
          being read long before it stopped being true. */}
      {substitutes && (
        <div className="ws-warnline" style={{ marginTop: 5 }}>
          <AlertTriangle size={13} />
          <p>
            {model?.display_name} can't take references — running on a model that can.
            {why && (
              <span className="why">
                Keeping the identity anchor matters more than the model.
                {picks.length > 0 && " The LoRAs are on the model you picked, so they go with it."}
              </span>
            )}
          </p>
          <button type="button" onClick={() => setWhy((v) => !v)}>{why ? "less" : "why"}</button>
        </div>
      )}
    </>
  );
}
