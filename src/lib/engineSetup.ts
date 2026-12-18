// The engine window's judgements, kept pure so they can be tested.
//
// `EngineModal` answers four questions about every model before it offers a
// download — is it here already, will it run on this machine, is there room
// for it, and what happens when the transfer goes wrong — and each answer used
// to be a condition written inline beside the button that depended on it.
// They are here instead, because every one of them fails QUIETLY when wrong:
// a family misfiled as "won't run" is a model nobody is offered, a disk check
// that is wrong in the generous direction is a 20GB download that dies at
// 19GB, and a cancel reported as a failure reads as a broken app.
import {
  bestVariant, precisionBlocker, variantFiles, variantInstalled,
  type EngineFile, type FitHost, type ModelFamily, type ModelVariant,
} from "./engineCatalog.ts";

/** Where a family stands on THIS machine. Exactly one of four. */
export type FamilyState =
  /** at least one variant is fully on disk */
  | "installed"
  /** nothing on disk, and at least one variant fits this machine */
  | "available"
  /** nothing on disk, and no variant fits */
  | "incompatible"
  /** the hardware has not been read yet — NOT "incompatible". Classifying
   *  before the probe lands would file every family as won't-run for a frame
   *  and hide the whole catalogue behind a filter. */
  | "checking";

export function familyState(
  fam: ModelFamily, have: Set<string>, budgetGb: number, ramGb: number, hwKnown: boolean,
  /** what kind of machine — `desktop.machineHost`. On a Mac a family whose
   *  only fitting rungs are fp8/int8 is not runnable, and the filter has to
   *  agree with the rows it is sorting. */
  host?: FitHost,
): FamilyState {
  if (fam.variants.some((v) => variantInstalled(fam, v, have))) return "installed";
  if (!hwKnown) return "checking";
  return bestVariant(fam, budgetGb, ramGb, host) ? "available" : "incompatible";
}

/** The filter over those states. `fits` = installed + available, which is the
 *  default: the guided view is "what you have, and what you could get", with
 *  what cannot run one click away rather than mixed in.
 *
 *  `apple` is not a state. It asks whether any rung's precision can execute
 *  on Apple silicon (`runsOnAppleSilicon`), which is a different question
 *  from whether the weights fit this machine's memory. */
export type ModelFilter = "fits" | "apple" | "installed" | "incompatible" | "all";

export const FILTERS: { id: ModelFilter; label: string }[] = [
  { id: "fits", label: "Fits this machine" },
  { id: "apple", label: "Apple silicon" },
  { id: "installed", label: "Installed" },
  { id: "incompatible", label: "Won't run here" },
  { id: "all", label: "All" },
];

const APPLE: FitHost = { unified: true, mps: true };

/** A rung whose weights this engine can execute on Apple silicon's GPU.
 *  fp8 and int8 are refused at any memory size. */
export function rungRunsOnAppleSilicon(v: Pick<ModelVariant, "precision">): boolean {
  return !precisionBlocker(v.precision, APPLE);
}

/** A family with at least one such rung. The int8 checkpoint beside a GGUF
 *  does not hide the family — the row filter drops that rung. */
export function runsOnAppleSilicon(fam: ModelFamily): boolean {
  return fam.variants.some(rungRunsOnAppleSilicon);
}

export function passesFilter(state: FamilyState, f: ModelFilter): boolean {
  if (f === "all") return true;
  // Counted from the family, not from this state. A call that only has the
  // state cannot answer it, and treating it as "won't run" would file every
  // GGUF family there.
  if (f === "apple") return false;
  // A family still being checked is shown under "fits" — hiding it would make
  // the list flash empty while the probe is in flight.
  if (f === "fits") return state !== "incompatible";
  if (f === "installed") return state === "installed";
  return state === "incompatible";
}

export function filterCounts(
  states: FamilyState[], families?: ModelFamily[],
): Record<ModelFilter, number> {
  const out: Record<ModelFilter, number> = {
    fits: 0, apple: 0, installed: 0, incompatible: 0, all: 0,
  };
  states.forEach((s, i) => {
    for (const f of FILTERS) {
      if (f.id === "apple") {
        if (families && runsOnAppleSilicon(families[i])) out.apple++;
      } else if (passesFilter(s, f.id)) out[f.id]++;
    }
  });
  return out;
}

/* ── disk ─────────────────────────────────────────────────────────────── */

/** Headroom kept free after a download. A disk filled to the last byte breaks
 *  more than this app — and a model that fits with 200MB to spare will not
 *  have room for the renders it exists to make. */
export const DISK_HEADROOM_MB = 2048;

export interface DiskVerdict {
  /** MB still to fetch, after what is on disk and what a `.part` holds */
  needMb: number;
  /** free MB, or null when unknown */
  freeMb: number | null;
  /** free after the download, or null when unknown */
  afterMb: number | null;
  ok: boolean;
  /** a sentence when not ok; null otherwise */
  why: string | null;
}

/**
 * Is there room? Unknown free space is NOT a refusal — a probe that failed is
 * not evidence the disk is full, and refusing would lock the whole catalogue
 * on a machine where `free_disk_mb` came back 0 for a reason of its own.
 */
export function diskVerdict(
  files: EngineFile[], have: Set<string>, partialMb: Record<string, number>, freeMb: number | null,
): DiskVerdict {
  const needMb = Math.max(0, files
    .filter((f) => !have.has(f.filename))
    .reduce((n, f) => n + f.size_mb - (partialMb[f.filename] ?? 0), 0));
  if (freeMb == null || freeMb <= 0) {
    return { needMb, freeMb: null, afterMb: null, ok: true, why: null };
  }
  const afterMb = freeMb - needMb;
  const ok = afterMb >= DISK_HEADROOM_MB;
  const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
  return {
    needMb, freeMb, afterMb, ok,
    why: ok ? null
      : `needs ${gb(needMb)} and ${gb(freeMb)} is free — free up `
        + `${gb(DISK_HEADROOM_MB - afterMb)}, or point downloads at a ComfyUI on a bigger drive`,
  };
}

/**
 * Free space where a download will LAND, or null when that is not known.
 *
 * `models_free_mb` is measured on the models directory's own volume. Without
 * it (an older build, or a path no mounted volume contains) the machine-level
 * `free_disk_mb` is only a valid stand-in when the models directory is OUR
 * engine's — that lives under the app data dir, which is the volume
 * `free_disk_mb` measures. For a LINKED ComfyUI the two can be different
 * drives, so the answer is unknown and the disk gate stands down rather than
 * refusing on the wrong drive's number.
 */
export function downloadFreeMb(
  status: { models_free_mb?: number | null; models_linked?: boolean } | null,
  hw: { free_disk_mb: number } | null,
): number | null {
  if (status?.models_free_mb != null && status.models_free_mb > 0) return status.models_free_mb;
  if (status?.models_linked) return null;
  return hw && hw.free_disk_mb > 0 ? hw.free_disk_mb : null;
}

/* ── when a download ends ─────────────────────────────────────────────── */

/** Rust's `CANCELED_MSG` begins with this. Matched as a prefix so a future
 *  rewording of the tail does not turn every Stop into a red failure. */
export const CANCELED_PREFIX = "canceled";

export const isCanceled = (msg: string) =>
  msg.replace(/^.*?:\s*/, "").toLowerCase().startsWith(CANCELED_PREFIX)
  || msg.toLowerCase().startsWith(CANCELED_PREFIX);

export interface Failure {
  /** one short line: what went wrong */
  headline: string;
  /** what to do about it */
  action: string;
  /** whether Retry can plausibly fix it (and resume the part already fetched) */
  retry: boolean;
}

/**
 * Turn a download error into something a person can act on. The raw text is
 * kept by the caller as the detail; this is the sentence above it. Each branch
 * is a message the Rust side (`download_one`) or the browser (`get`) actually
 * produces — see those for the originals.
 */
export function explainFailure(raw: string): Failure {
  const m = raw.toLowerCase();
  if (m.includes("html page") || /\b(401|403)\b/.test(m)) {
    // `get` appends this when it sent a Hugging Face token and the host still
    // refused. The licence gate is the usual reason; Retry is the right next
    // step once they have accepted it. The mirror sentence would be a lie —
    // the token path never asked the mirror.
    if (m.includes("hugging face token was sent")) {
      return { headline: "Hugging Face refused the download",
               action: "Accept this model's licence on its page, then Retry. What already arrived is kept.",
               retry: true };
    }
    return { headline: "The server refused the download",
             action: "This file is gated upstream and the studio mirror does not carry it.",
             retry: false };
  }
  if (/\b404\b/.test(m)) {
    return { headline: "The file is no longer at its address",
             action: "The catalogue entry is out of date — nothing was written.", retry: false };
  }
  if (m.includes("no space") || m.includes("disk full") || m.includes("os error 28")) {
    return { headline: "The disk filled up",
             action: "Free some space, then Retry — the part already fetched is kept.",
             retry: true };
  }
  if (m.includes("ended early") || m.includes("transfer failed") || m.includes("request failed")
      || m.includes("timed out") || m.includes("connection")) {
    return { headline: "The connection dropped",
             action: "Retry picks up where it stopped — nothing already fetched is lost.",
             retry: true };
  }
  if (m.includes("checksum")) {
    return { headline: "The file arrived damaged",
             action: "The damaged copy was removed. Retry fetches it again.", retry: true };
  }
  if (m.includes("already downloading")) {
    return { headline: "Already downloading",
             action: "Another window started this file — its progress shows here shortly.",
             retry: false };
  }
  if (m.includes("could not resolve where") || m.includes("no source")) {
    return { headline: "Nowhere to fetch it from", action: "No source is available for this file.",
             retry: false };
  }
  return { headline: "The download failed", action: "Retry resumes from what is already on disk.",
           retry: true };
}
