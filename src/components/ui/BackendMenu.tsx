// The LLM backend list, grouped by plane — for use inside any Dropdown body.
//
// THE SHAPE IS `TieredModelMenu`'S, and for the same reason: this is the second
// picker in the app that has to answer "where does it run and who pays", and
// the first one learned that a flat list puts "your Anthropic key" next to "the
// studio's subscription" with nothing but the word "key" between them. It also
// learned the cost of letting each surface build its own: the wizard's copy
// never grew tiers, never grew the blocked states, and went on offering rows
// that answer 403 long after the dock stopped.
//
// So the rows live here and the two surfaces own only their trigger — a dock
// chip and a settings row, which is exactly the split `TieredModelMenu`
// documents for its own five callers.
//
// It reads the ROLE and the KEYS itself rather than taking them as props.
// Those are the two inputs `backendBlocked` needs, and a prop is a call site
// free to forget one — which is how a picker ends up offering a member the
// studio's own subscription.
import React from "react";
import { Check } from "lucide-react";
import { TIER_META, TIER_ORDER, type ModelTier } from "../../lib/localModels";
import { backendBlocked, availableBackends, type DirectorBackend } from "../../lib/director";
import {
  REASONING_EFFORTS, reasoningEffortLabel, setOpenaiReasoningEffort,
  subscribeOpenaiReasoningEffort, openaiReasoningEffort, OPENAI_REASONING_EFFORT,
  byokBackendProvider, type ReasoningEffort,
} from "../../lib/byokChat";
import { useIsAdmin } from "../../lib/auth";
import { useByok, useGrokCliEnabled } from "../../hooks/useByok";
import { grokCliProbed, grokCliSnapshot, refreshGrokCli, subscribeGrokCli } from "../../lib/grokCli";
import { useWorkspaceStore } from "../../stores/useWorkspaceStore";
import { TierIcon } from "./TieredModelMenu";
import BrandIcon from "./BrandIcon";
import { brandForBackend } from "../../lib/brands";
import { groupBackendsByProvider } from "../../lib/modelSort";

/** The short name for a closed chip — the menu's own `model`, not the long
 *  label, so a shut picker says the same thing the open one does. */
export function backendShort(id: string | undefined): string {
  return availableBackends().find((b) => b.id === id)?.model ?? "Auto";
}

/** What sits under that name on the chip: the connection, which is the half a
 *  shut picker most needs ("Subscription" vs "your key"). */
export function backendTierLabel(id: string | undefined): string {
  return availableBackends().find((b) => b.id === id)?.connection ?? "";
}

/** The closed chip's second word. An OpenAI model carries the reasoning
 *  effort the next turn will send. Every other backend carries its connection. */
export function backendChipLevel(id: string | undefined, effort: ReasoningEffort): string {
  return byokBackendProvider(id) === "openai" ? reasoningEffortLabel(effort) : backendTierLabel(id);
}

const EFFORT_HINT: Record<ReasoningEffort, string> = {
  low: "Less thinking. Faster and cheaper, for short edits and tool use.",
  medium: "The usual level. Planning and multi-step edits.",
  high: "More thinking. Slower, for a turn that has to judge.",
};

/** The effort stored on this machine, and a re-render when it changes. */
export function useOpenaiReasoningEffort(): ReasoningEffort {
  return React.useSyncExternalStore(
    subscribeOpenaiReasoningEffort,
    openaiReasoningEffort,
    () => OPENAI_REASONING_EFFORT,
  );
}

export default function BackendMenu({
  value, onPick, close, disabled,
}: {
  value: string | undefined;
  onPick: (id: string) => void;
  /** the Dropdown's own close callback — a pick should shut the menu */
  close?: () => void;
  /** the whole list is inert (the wizard's mature mode pins the backend) */
  disabled?: boolean;
}) {
  const isAdmin = useIsAdmin();
  const { keyed } = useByok();
  const grokCli = useGrokCliEnabled();
  const cli = React.useSyncExternalStore(subscribeGrokCli, grokCliSnapshot, grokCliSnapshot);
  React.useEffect(() => { if (grokCli) void refreshGrokCli(); }, [grokCli]);
  const ws = useWorkspaceStore();
  const backends = availableBackends(keyed, { keep: value, grokCli });
  const effort = useOpenaiReasoningEffort();

  const row = (b: DirectorBackend) => {
    const blocked = disabled ? { why: "" } : backendBlocked(b, {
      admin: isAdmin, keyed, grokCli, cli, cliProbed: grokCliProbed(),
    });
    return (
      <button key={b.id} title={blocked?.why || b.hint}
              className={"ws-menu-row ws-modelpick" + (value === b.id ? " on" : "")}
              style={blocked ? { opacity: 0.5 } : undefined}
              // A row whose fix is the USER'S own stays clickable and goes to
              // the screen that performs it; a sentence naming a fix with
              // nowhere to go is worse than no row.
              disabled={!!blocked && !("fix" in blocked && blocked.fix)}
              onClick={() => {
                if (blocked && "fix" in blocked && blocked.fix === "keys") {
                  close?.();
                  ws.openModal({ kind: "engine", tab: "keys" });
                  return;
                }
                if (blocked) return;
                close?.(); onPick(b.id);
              }}>
        <span className="top">
          {(() => {
            const brand = brandForBackend(b.id);
            return brand ? <BrandIcon brand={brand} size={14} style={{ marginRight: 2 }} /> : null;
          })()}
          <span className="nm">{b.model}</span>
          <span className="chip">{b.connection}</span>
          {b.flag && <span className="flag">{b.flag}</span>}
          {value === b.id && !blocked
            && <Check size={13} style={{ color: "#58a6ff", flex: "none" }} />}
        </span>
        <span className="hint">{blocked?.why || b.hint}</span>
      </button>
    );
  };

  return (
    <>
      <div className="ws-menu-label">Model</div>
      {/* `auto` is a ROUTER rather than a place, so it stays ungrouped at the
          top — it is the answer to "just pick for me", not a fourth plane. */}
      {backends.filter((b) => !b.tier).map(row)}
      {TIER_ORDER.map((t: ModelTier) => {
        const group = backends.filter((b) => b.tier === t);
        if (!group.length) return null;
        if (t === "byok") {
          return (
            <React.Fragment key={t}>
              <div className="gd-tier">
                <TierIcon tier={t} />
                <b>{TIER_META[t].label}</b>
                <em>{TIER_META[t].cost}</em>
              </div>
              {groupBackendsByProvider(group).map((pg) => (
                <React.Fragment key={`k-${pg.provider}`}>
                  <div className="ws-menu-sub">{pg.label}</div>
                  {pg.provider === "openai" && (
                    <>
                      <div className="gd-tierblurb">
                        Reasoning — how long the model thinks before it answers.
                      </div>
                      <div className="tm-qrow" role="group" aria-label="Reasoning effort">
                        {REASONING_EFFORTS.map((e) => (
                          <button key={e} type="button"
                                  className={"ws-pillbtn" + (e === effort ? " on" : "")}
                                  title={EFFORT_HINT[e]}
                                  onClick={(ev) => {
                                    ev.preventDefault();
                                    setOpenaiReasoningEffort(e);
                                  }}>
                            {e}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {pg.rows.map(row)}
                </React.Fragment>
              ))}
            </React.Fragment>
          );
        }
        return (
          <React.Fragment key={t}>
            <div className="gd-tier">
              <TierIcon tier={t} />
              <b>{TIER_META[t].label}</b>
              <em>{t === "cloud" && !isAdmin ? "coming soon" : TIER_META[t].cost}</em>
            </div>
            {group.map(row)}
          </React.Fragment>
        );
      })}
    </>
  );
}
