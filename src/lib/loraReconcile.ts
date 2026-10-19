// Bring the hub's LoRA registry up to date with what is actually on disk.
//
// WHY THIS IS A RECONCILE AND NOT A STEP IN THE DOWNLOAD. The hub's download is
// fire-and-forget on purpose (a 12GB file is not a modal's lifetime) and it
// registers the adapter BEFORE the bytes land — so at download time there is
// no file to read. What does see the file arrive is the engine poll
// (`useLocalEngine`, every few seconds), and that is where this runs: an entry
// whose file is now on disk and has not been read yet is probed, and an entry
// that turned out to be a `.zip` pack is unpacked into the adapters it holds.
// The same pass covers a download that finished while the app was closed.
//
// CHEAP WHEN THERE IS NOTHING TO DO: a walk over the registry and a Set
// lookup. Real work is capped per pass, one pass runs at a time, and an entry
// that failed carries its `problem` rather than being retried every poll —
// the Installed view offers the retry.
import type { EngineStatus } from "./desktop.ts";
import {
  allLocalLoras, forgetLocalLora, isPack, registerLocalLora, updateLocalLora,
  type LocalLora, type LocalLoraMap,
} from "./localLoras.ts";
import { PROBE_VERSION, probeHeader, type LoraHeaderInfo } from "./loraProbe.ts";

export interface PackReport {
  extracted: string[];
  existing: string[];
  skipped: [string, string][];
}

export interface ReconcileDeps {
  header: (filename: string) => Promise<LoraHeaderInfo>;
  extract: (filename: string) => Promise<PackReport>;
  registry: () => LocalLoraMap;
  register: (l: LocalLora) => void;
  update: (filename: string, patch: Partial<LocalLora>) => void;
  forget: (filename: string) => void;
}

/** At most this many files read or unpacked per poll: a first launch with a
 *  folder of fifty hub LoRAs spreads its header reads over a few polls rather
 *  than stalling one. */
export const MAX_PER_PASS = 4;

let running = false;

const said = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 240);
const stem = (f: string) => f.replace(/\.[^.]+$/, "");

export async function reconcileLocalLoras(
  status: EngineStatus | null, deps: ReconcileDeps,
): Promise<{ probed: string[]; unpacked: string[] }> {
  const done = { probed: [] as string[], unpacked: [] as string[] };
  if (!status || running) return done;
  running = true;
  try {
    const have = new Set(status.files ?? []);
    let work = 0;
    for (const l of Object.values(deps.registry())) {
      if (work >= MAX_PER_PASS) break;
      if (!have.has(l.filename) || l.problem) continue;
      if (isPack(l.filename)) {
        work++;
        try {
          const r = await deps.extract(l.filename);
          const members = [...r.extracted, ...r.existing];
          // Every adapter in the pack inherits what the hub knew about the
          // download — family, trigger, the author's range and words — and
          // is named apart when there is more than one of them.
          for (const m of members) {
            const { probe: _p, problem: _q, ...meta } = l;
            deps.register({ ...meta, filename: m,
                            name: members.length > 1 ? `${l.name} · ${stem(m)}` : l.name });
          }
          deps.forget(l.filename);
          done.unpacked.push(l.filename);
        } catch (e) {
          deps.update(l.filename, { problem: `could not unpack this pack: ${said(e)}` });
        }
        continue;
      }
      if (l.probe?.v === PROBE_VERSION) continue;
      work++;
      try {
        deps.update(l.filename, { probe: probeHeader(await deps.header(l.filename)) });
        done.probed.push(l.filename);
      } catch (e) {
        deps.update(l.filename, { problem: `could not read its header: ${said(e)}` });
      }
    }
  } finally {
    running = false;
  }
  return done;
}

/** The live wiring: the Rust commands and the localStorage registry. */
export function liveReconcileDeps(
  invokeStrict: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): ReconcileDeps {
  return {
    header: (filename) => invokeStrict<LoraHeaderInfo>("lora_header", { filename }),
    extract: (filename) => invokeStrict<PackReport>("extract_lora_pack", { filename }),
    registry: allLocalLoras,
    register: registerLocalLora,
    update: updateLocalLora,
    forget: forgetLocalLora,
  };
}
