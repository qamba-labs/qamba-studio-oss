// A failed local render that ran out of memory, and what would fit instead.
//
// Shown under the failed row in the queue. The classification is the same
// pure function the render used when it failed (oomClassify.ts), re-run over
// the stored message; nothing renders here unless there is evidence it was
// memory. The remedies are computed for THIS machine (oomRemedies.ts) and each
// one queues a NEW job — the failed row stays as the record, the same rule
// the queue's own Retry follows — or frees the engine for a retry by hand.
// Nothing retries on its own: the same settings would run out again.
import { useEffect, useMemo, useState } from "react";
import { Loader2, MemoryStick } from "lucide-react";
import type { Job } from "../../lib/db/types";
import { enqueueJob, USER_PRIORITY } from "../../lib/db/jobs";
import { DEFAULT_COMFY, freeEngineMemory } from "../../lib/comfyLocal";
import { engineLaunchSettings, engineStatus, invoke, isDesktop, setEngineLaunch } from "../../lib/desktop";
import { onLocalWorker } from "../../lib/localWorker";
import { classifyFailure, failureTitle } from "../../lib/oomClassify";
import { oomRemedies, type Remedy } from "../../lib/oomRemedies";
import { useHardware } from "../../hooks/useHardware";

export default function OomRemedies({ job, onDone }: { job: Job; onDone?: (msg: string) => void }) {
  const cls = useMemo(() => classifyFailure({ message: job.error_msg }), [job.error_msg]);
  const hw = useHardware();
  const [installed, setInstalled] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (!cls) return;
    let live = true;
    void engineStatus().then((st) => { if (live && st) setInstalled(new Set(st.files)); })
      .catch(() => {});
    return () => { live = false; };
  }, [cls]);

  if (!cls || job.lane !== "local") return null;
  const payload = (job.payload ?? {}) as Record<string, unknown>;
  const remedies = oomRemedies({ model_id: job.model_id, payload }, cls, hw, installed);

  const run = async (r: Remedy) => {
    const a = r.action;
    if (!a) return;
    setBusy(r.id);
    try {
      if (a.kind === "free") {
        await freeEngineMemory((payload.engine_base as string) || DEFAULT_COMFY);
        setDone("Engine memory freed — retry when ready");
      } else if (a.kind === "reserve") {
        const v = await engineLaunchSettings();
        await setEngineLaunch({ reserveExtraGb: (v?.settings.reserve_extra_gb ?? 0) + 1 });
        // NEVER MID-RENDER: killing the engine kills the render in it. Only
        // OUR process restarts; a linked ComfyUI is not ours to stop.
        let rendering = false;
        onLocalWorker((s) => { rendering = s.running; })();
        const st = await engineStatus();
        if (st?.running && !rendering) {
          await invoke("stop_engine");
          await invoke("start_engine");
          setDone("Engine restarted with 1GB more reserved — retry when it is up");
        } else {
          setDone("Saved — applies the next time the engine starts");
        }
      } else {
        const patch = a.kind === "shorter" ? { duration_ms: a.durationMs }
          : a.kind === "smaller" ? { width: a.width, height: a.height } : {};
        await enqueueJob({
          kind: job.kind, lane: job.lane as "local",
          payload: { ...payload, ...patch,
                     label: `${(payload.label as string) ?? job.kind} · ${r.label.toLowerCase()}` },
          priority: USER_PRIORITY,
          project_id: job.project_id ?? undefined,
          episode_id: job.episode_id ?? undefined,
          model_id: a.kind === "rung" ? a.modelId : job.model_id ?? undefined,
        });
        setDone(`Queued: ${r.label.toLowerCase()}`);
      }
      onDone?.(r.label);
    } catch (e) {
      setDone(`Could not: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="ws-oom" data-oom={cls.kind}>
      <div className="ws-oom-head">
        <MemoryStick size={12} />
        <span>{failureTitle(cls.kind)}</span>
        {cls.node && <span className="m">· {cls.node}</span>}
      </div>
      {!isDesktop() ? (
        // Every remedy is computed for the machine that rendered it and acts
        // on ITS engine — a browser tab is neither.
        <div className="ws-oom-done">Open the desktop app on the machine that rendered it for renders that fit there.</div>
      ) : done ? <div className="ws-oom-done">{done}</div> : (
        <div className="ws-oom-acts">
          {remedies.map((r) => r.action ? (
            <button key={r.id} className="ws-microbtn" title={r.detail} disabled={!!busy}
                    onClick={() => void run(r)}>
              {busy === r.id && <Loader2 size={11} className="ns-spin" />}{r.label}
            </button>
          ) : (
            <span key={r.id} className="ws-oom-note">
              <b>{r.label}</b>: {r.detail}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
