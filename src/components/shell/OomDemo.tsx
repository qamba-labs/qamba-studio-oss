// Failed local renders in each memory kind, for `/ui/oom`: what the queue row
// says under a render that ran out, and which remedies this machine gets. The
// kinds are unit-tested; what only a picture checks is that an ordinary
// failure gets NOTHING, and that the RAM case does not offer a smaller render.
import type { Job } from "../../lib/db/types";
import OomRemedies from "./OomRemedies";

const base = {
  kind: "clip_gen", lane: "local", status: "error", model_id: "local:minimax-h3/h3-int8",
  project_id: null, episode_id: null,
} as const;
const job = (id: string, error_msg: string, payload: Record<string, unknown>) =>
  ({ ...base, id, error_msg, payload: { label: "clip", ...payload } }) as unknown as Job;

const JOBS: Array<[string, Job]> = [
  ["graphics memory", job("a", "Out of graphics memory — SamplerCustomAdvanced #13: "
    + "torch.OutOfMemoryError: Allocation on device",
    { width: 1280, height: 704, duration_ms: 10_000, start_asset_id: "s" })],
  ["system memory", job("b", "Out of system memory — KSampler #3: RuntimeError: "
    + "DefaultCPUAllocator: not enough memory", { width: 864, height: 480, duration_ms: 4000 })],
  ["engine vanished", job("c", "The engine stopped mid-render — most likely out of memory — "
    + "the engine exited mid-render without an error of its own",
    { width: 1280, height: 704, duration_ms: 12_000 })],
  ["an ordinary failure", job("d", "CLIPLoader #4: SafetensorError: incomplete metadata",
    { width: 1280, height: 704, duration_ms: 4000 })],
];

export default function OomDemo() {
  return (
    <div className="ws-card" style={{ display: "flex", flexDirection: "column", gap: 14, padding: 18,
                                      margin: 20, maxWidth: 380 }}>
      {JOBS.map(([name, j]) => (
        <div key={j.id} data-case={name}>
          <div className="mono" style={{ fontSize: 10.5, color: "#7c8599" }}>{name}</div>
          <div className="mono" style={{ fontSize: 10.5, color: "var(--red-ink)", marginTop: 2 }}>
            {(j.error_msg ?? "").slice(0, 70)}
          </div>
          <OomRemedies job={j} />
        </div>
      ))}
    </div>
  );
}
