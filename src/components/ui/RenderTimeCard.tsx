// The wizard's "Render time" card: an episode's estimate, where it came from,
// and how sure it is.
//
// It was hidden for as long as every number in it was a constant (no master
// pass had ever recorded a size, so the estimator had nothing to learn from).
// What it may say now is bounded by `etaModel`'s honesty rules: a range beside
// the number, the basis in plain words, and "calibrating" — never a figure —
// when there is no history for this model on this plane.
import { Cpu } from "lucide-react";
import { finishClock, fmtEstimate, fmtEta, type EtaEstimate } from "../../lib/etaModel";

export default function RenderTimeCard({ eta, where, blocks, now, cap }: {
  eta: EtaEstimate | null;
  where: string;
  blocks: number;
  /** For the harness, so a screenshot's clock does not depend on the hour. */
  now?: Date;
  /** This machine's block ceiling, said out loud: shorter blocks are a real
   *  quality cost (long ones measured ~35% cleaner per second). */
  cap?: string | null;
}) {
  const basis = eta ? eta.basis[0].toUpperCase() + eta.basis.slice(1) + "." : "Reading past renders…";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
      <span className="ws-mlabel" style={{ fontSize: 10.5, color: "var(--low)" }}>Render time</span>
      <div data-eta={eta?.confidence ?? "loading"}
           style={{ padding: 12, borderRadius: 16, border: "1px solid var(--press)",
                    background: "var(--a025)", display: "flex", flexDirection: "column", gap: 8 }}>
        <span style={{ fontSize: 22, fontWeight: 700, letterSpacing: "-.02em" }}>
          {eta ? fmtEstimate(eta) : "…"}
        </span>
        <div className="mono" style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11.5,
                                       color: "var(--mid)" }}>
          <Cpu size={12} />
          <span>{where} · {blocks} block{blocks === 1 ? "" : "s"}</span>
        </div>
        {eta?.seconds != null && (
          <span className="mono" style={{ fontSize: 11, color: "#7c8599", lineHeight: 1.6 }}>
            <span style={{ whiteSpace: "nowrap" }}>done around {finishClock(eta.seconds, now)}</span>
            {eta.low != null && eta.high != null && eta.high > eta.low && (
              <><br /><span style={{ whiteSpace: "nowrap" }}>
                usually {fmtEta(eta.low)} to {fmtEta(eta.high)}
              </span></>
            )}
          </span>
        )}
        <span style={{ fontSize: 12, lineHeight: 1.5, color: "var(--mid)" }}>{basis}</span>
        {cap && (
          <span data-cap style={{ fontSize: 12, lineHeight: 1.5, color: "var(--st-generating-ink)" }}>{cap}</span>
        )}
      </div>
    </div>
  );
}
