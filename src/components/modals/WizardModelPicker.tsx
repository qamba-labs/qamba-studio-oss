// The one-shot wizard's model cards, grouped by WHERE THEY RUN.
//
// One component, two pickers (video and voice), because the question is the
// same one and answering it twice is how they came to disagree: the flat lists
// this replaces each carried a hand-written "studio cloud" per row, which on
// the desktop was wrong for three of the five video rows and for Breeze.
//
// PRESENTATIONAL ONLY. Every decision — which tier a row is on, whether it can
// be picked, and the sentence when it cannot — is `wizardModels.ts`, which is
// pure and tested against machines this repo cannot produce on demand. What is
// here is the layout, and `/ui/wizmodels` is where it is looked at.
import React, { useState } from "react";
import { TIER_ORDER, TIER_META, type ModelTier } from "../../lib/localModels";
import { TierIcon } from "../ui/TieredModelMenu";
import { appleSiliconOffers, parsePick, type WizardBlock, type WizardOffer } from "../../lib/wizardModels";
import { pickerRows } from "../../lib/byokCatalog";
import { useByok } from "../../hooks/useByok";

/** Where a refusal's fix lives, as the button that goes there. Naming the
 *  DESTINATION rather than the problem — "download it" beside "not downloaded
 *  yet" is the same fact twice, and a button labelled with the fault reads as
 *  a warning rather than as somewhere to go. */
const FIX_LABEL: Record<NonNullable<WizardBlock["fix"]>, string> = {
  engine: "Set up the engine",
  models: "Download it",
  // THE DESTINATION, not the engine: `onFix` opens the engine window's SPEECH
  // TAB, which hosts every local speech engine — so naming one of them put
  // "Set up Breeze" under a refusal about Qwen, which is the button pointing
  // at the wrong thing on a card that had just named the right one.
  speech: "Set up speech",
  keys: "Add a key",
};

export default function WizardModelPicker({
  label, offers, value, onPick, onFix, cloudOpen, blurbs, appleSilicon,
}: {
  /** the `.ws-mlabel` above the whole group ("Video model") */
  label: string;
  offers: WizardOffer[];
  value: string;
  onPick: (id: string) => void;
  /** open the engine window on the tab that performs a refusal's fix */
  onFix: (tab: NonNullable<WizardBlock["fix"]>) => void;
  /**
   * This machine is Apple silicon. Offers the filter that hides cards whose
   * weights this GPU cannot run — fp8 and int8 checkpoints, and anything the
   * desktop map does not carry. Absent on a discrete GPU, where the question
   * does not come up.
   */
  appleSilicon?: boolean;
  /**
   * Whether the studio's own account is this user's to spend.
   *
   * A PROP here, unlike `TieredModelMenu`'s own `useIsAdmin()`. That component
   * is the picker for nine surfaces, where a prop is nine call sites free to
   * forget it; this one has two, both in a modal that already holds the
   * answer — and `/ui/wizmodels` needs to show both accounts side by side,
   * which a hook read from a session it does not have cannot do.
   */
  cloudOpen: boolean;
  /**
   * What each section says under its heading, where the shared one is wrong.
   *
   * `TIER_META`'s blurbs are written for MODEL rows — "Your ComfyUI and your
   * Ollama" is exactly right over a checkpoint and names two engines that have
   * nothing to do with recording a line. A picker whose section headings
   * describe the wrong software is the same lie the per-row "studio cloud"
   * was, one level up.
   */
  blurbs?: Partial<Record<ModelTier, string>>;
}) {
  const [gpuOnly, setGpuOnly] = useState(false);
  // The same untick as every other model menu. The card already chosen stays
  // so the step can still name it.
  const { config } = useByok();
  const allowed = pickerRows(offers, config.hidden, parsePick(value).id);
  const shown = appleSilicon && gpuOnly ? appleSiliconOffers(allowed) : allowed;
  const groups = TIER_ORDER
    .map((tier) => {
      const rows = shown.filter((o) => o.tier === tier);
      // A REFUSAL THE WHOLE SECTION SHARES IS SAID ONCE, on the heading. Every
      // studio card is refused to a member for the same reason, and to a local
      // project for another. A row that is refused for its OWN reason — Grok,
      // which wants an xAI key rather than the studio's account — still sits
      // in the section, and the shared sentence stays on the heading so the
      // other cards are not left grey with nothing said about why.
      const tierBlock = rows.find((o) => o.blocked?.tier)?.blocked ?? null;
      return { tier, rows, tierBlock };
    })
    .filter((g) => g.rows.length);

  return (
    <div data-picker={label}
         style={{ display: "flex", flexDirection: "column", gap: 9 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span className="ws-mlabel" style={{ fontSize: 10.5, color: "var(--low)" }}>{label}</span>
        {appleSilicon && (
          <div className="wz-gpu" role="radiogroup" aria-label="Filter video models">
            <button type="button" role="radio" aria-checked={!gpuOnly}
                    className={gpuOnly ? "" : "on"}
                    onClick={() => setGpuOnly(false)}>All</button>
            <button type="button" role="radio" aria-checked={gpuOnly}
                    className={gpuOnly ? "on" : ""}
                    onClick={() => setGpuOnly(true)}>Apple silicon</button>
          </div>
        )}
      </div>
      <div role="radiogroup" aria-label={label}
           style={{ display: "flex", flexDirection: "column", gap: 9 }}>
      {appleSilicon && gpuOnly && groups.length === 0 && (
        <div className="wz-why" style={{ margin: "0 2px" }}>
          Nothing here runs on Apple silicon's GPU yet. A GGUF version does, once it is downloaded.
        </div>
      )}
      {groups.map((g) => (
        <React.Fragment key={g.tier}>
          <div className="wz-tier">
            <TierIcon tier={g.tier} />
            <b>{TIER_META[g.tier].label}</b>
            <span style={{ flex: 1 }} />
            {/* The studio's cloud is real and is not a member's to spend yet,
                so the chip says WHEN rather than what it would cost — said on
                the HEADER because it is true of the whole section, which is
                also what stops it burying what each row is. */}
            {/* THE ACCOUNT DECIDES THIS, not whether every row happens to be
                refused: a member whose own key already unlocked one row is
                still not able to spend the studio's, and a chip reading
                "studio account" there says the opposite. */}
            <em className={g.tier === "cloud" && !cloudOpen ? "soon" : undefined}>
              {g.tier === "cloud" && !cloudOpen
                ? (g.tierBlock?.chip ?? "coming soon")
                : TIER_META[g.tier].cost}
            </em>
          </div>
          <div className="wz-tierblurb">{blurbs?.[g.tier] ?? TIER_META[g.tier].blurb}</div>
          {/* Only where the chip could not carry it. "Coming soon" is three
              words and is already up there; "the pod cannot see a project that
              lives on this disk" is not, and it is the most important sentence
              on the screen for the person it applies to. */}
          {g.tierBlock && !g.tierBlock.chip && g.tierBlock.why && (
            <div className={"wz-why" + (g.tierBlock.fix ? " fixable" : "")}
                 style={{ margin: "0 2px 2px" }}>
              <span style={{ flex: 1, minWidth: 0 }}>{g.tierBlock.why}</span>
              {g.tierBlock.fix && (
                <button className="wz-fix" type="button"
                        onClick={() => onFix(g.tierBlock!.fix!)}>
                  {g.tierBlock.fixLabel ?? FIX_LABEL[g.tierBlock.fix]}
                </button>
              )}
            </div>
          )}
          {g.rows.map((o) => (
            <Row key={o.pick} o={o} on={o.pick === value} groupName={label}
                 onPick={() => onPick(o.pick)} onFix={onFix} />
          ))}
        </React.Fragment>
      ))}
      </div>
    </div>
  );
}

function Row({ o, on, onPick, onFix, groupName }: {
  o: WizardOffer; on: boolean;
  groupName: string;
  onPick: () => void;
  onFix: (tab: NonNullable<WizardBlock["fix"]>) => void;
}) {
  const note = o.blocked;
  const fix = note?.fix;
  const select = () => { if (!o.blocked) onPick(); };
  return (
    <div className={"wz-card" + (on ? " on" : "") + (o.blocked ? " off" : "")}
           data-model={o.id} data-tier={o.tier} data-pick={o.pick}
           data-blocked={o.blocked ? "1" : undefined}
           // A BLOCKED CARD IS INERT, and its fix is the button rather than
           // the card. `TieredModelMenu` sends a whole blocked ROW to the fix
           // because a 34px menu row has no room for a control; a card with a
           // radio in it reads as "select me", and navigating away from a
           // modal the user was choosing in is not what that gesture means.
           onClick={select}>
      <input className="wz-radio" type="radio" name={`wizard-model-${groupName}`}
             aria-label={o.price ? `${o.name}, ${o.price}` : o.name} checked={on} disabled={!!o.blocked}
             onChange={select} onClick={(e) => e.stopPropagation()} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span className="wz-name">
          <b>{o.name}</b>
          <span>{o.price}</span>
        </span>
        <span className="wz-blurb">{o.blurb}</span>
        {note && note.why && !note.tier && (
          <span className={"wz-why" + (fix ? " fixable" : "")}>
            <span style={{ flex: 1, minWidth: 0 }}>{note.why}</span>
            {fix && (
              <button className="wz-fix" type="button"
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onFix(fix); }}>
                {note.fixLabel ?? FIX_LABEL[fix]}
              </button>
            )}
          </span>
        )}
      </span>
    </div>
  );
}
