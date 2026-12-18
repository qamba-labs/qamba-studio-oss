// The wizard's render-time card in every state it can be in, at once — for
// `/ui/eta`. The states differ in what they are ALLOWED to claim (a number, a
// range, a clock, "calibrating"), and that is only checkable by looking.
import { estimateBatch, type EtaQuery, type TimingRow } from "../../lib/etaModel";
import RenderTimeCard from "./RenderTimeCard";

const Q: EtaQuery = { kind: "master_pass", modelId: "h3-pdd-local", mode: "r2v",
                      width: 1280, height: 736, frames: 328, coldLoad: true };
const rows = (n: number, rate: number, spread = 0.2): TimingRow[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: "master_pass", model_id: "h3-pdd-local", mode: "r2v", width: 1280, height: 736,
    frames: 328, wall_seconds: rate * (1 + spread * ((i % 5) - 2) / 2) * (1280 * 736 / 1e6) * 328,
  }));
const NOON = new Date(2026, 8, 25, 12, 0, 0);
const blocks = (n: number) => Array.from({ length: n }, () => Q);

const CASES: Array<[string, Parameters<typeof RenderTimeCard>[0]]> = [
  ["learned (high)", { eta: estimateBatch(rows(40, 1.0), blocks(12)), blocks: 12, where: "in the studio cloud", now: NOON }],
  ["learned (low)", { eta: estimateBatch(rows(4, 1.0, 0.6), blocks(3)), blocks: 3, where: "in the studio cloud", now: NOON }],
  ["no history (prior)", { eta: estimateBatch([], blocks(12)), blocks: 12, where: "in the studio cloud", now: NOON }],
  ["desktop, first render", { eta: estimateBatch([], blocks(8).map((q) => ({ ...q, plane: "desktop" as const }))),
                              blocks: 8, where: "on this machine", now: NOON }],
  ["desktop, capped blocks", { eta: estimateBatch(rows(6, 9.0).map((r) => ({ ...r, kind: "master_pass" })),
                                                  blocks(20).map((q) => ({ ...q, plane: "desktop" as const }))),
                               blocks: 20, where: "on this machine", now: NOON,
                               cap: "This machine renders up to 8.1s per block at 1280×704, so the episode is "
                                 + "cut into more, shorter blocks — same film." }],
  ["loading", { eta: null, blocks: 12, where: "in the studio cloud", now: NOON }],
];

export default function RenderTimeDemo() {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 18, padding: 20 }}>
      {CASES.map(([name, props]) => (
        <div key={name} data-case={name} style={{ width: 296 }}>
          <div className="mono" style={{ fontSize: 10.5, color: "var(--low)", marginBottom: 6 }}>{name}</div>
          <RenderTimeCard {...props} />
        </div>
      ))}
    </div>
  );
}
