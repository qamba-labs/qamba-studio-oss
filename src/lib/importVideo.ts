// Start a project from video you already have.
//
// The flow: create the project, optionally find the hard cuts in each file
// (`sceneCuts.ts`), copy each file into the project's own folder, register it
// in `assets`, and lay the clips end to end on the episode's Main cut. The
// caller then opens the timeline.
//
// WHY THE STORE IS PASSED IN RATHER THAN READ OFF THE URL. Every routed query
// in the app (`supabase.from`, `uploadMedia`, `enqueueJob`) finds its project
// in the address bar. An import runs on the projects home, where no project is
// in the address bar yet, so everything below goes through the new project's
// own store by id.
//
// The top half of this file is PURE (ordering, shot spans, clip placement,
// labels) and is what `importVideo.test.ts` covers. The runner imports its
// heavy modules dynamically so the test can load this file under node.
import { shotsFromCuts } from "./sceneCuts.ts";

/* ═══════════════════════════════════════════════════════════════ pure ══ */

/** Natural order: "shot 2" before "shot 10", case-insensitive. A folder of
 *  numbered clips is the common case and plain string order scrambles it. */
export function naturalCompare(a: string, b: string): number {
  const ax = a.toLowerCase().match(/\d+|\D+/g) ?? [];
  const bx = b.toLowerCase().match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(ax.length, bx.length); i++) {
    const x = ax[i], y = bx[i];
    if (x === y) continue;
    const nx = /^\d/.test(x), ny = /^\d/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      // "007" vs "7": the shorter (fewer leading zeros) first, so the order
      // is total and stable.
      if (x.length !== y.length) return x.length - y.length;
      continue;
    }
    return x < y ? -1 : 1;
  }
  return ax.length - bx.length;
}

/** The files in the order they go on the cut. Natural name order — the picker
 *  hands files back in an order the OS chooses, and a drop in whatever order
 *  the drag happened to carry them; neither is something a person meant. */
export function orderImportFiles<T extends { name: string }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => naturalCompare(a.name, b.name));
}

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|ogv)$/i;
/** Video by type, or by extension when the browser reports no type (a .mkv
 *  routinely arrives as ""). */
export function isVideoFile(f: { name: string; type?: string }): boolean {
  if (f.type) return f.type.startsWith("video/");
  return VIDEO_EXT.test(f.name);
}

/** A project title from the files: the first file's name without its
 *  extension or the underscores and dashes a camera puts in it. */
export function titleFromFiles(files: readonly { name: string }[]): string {
  const first = files[0]?.name ?? "";
  const base = first.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  if (!base) return "Imported video";
  return base.length > 60 ? base.slice(0, 60).trim() : base;
}

/** The media key an added file is stored under. Safe characters only,
 *  and unique per call through the stamp. */
export function importKey(name: string, stamp: number, i: number): string {
  const clean = name.replace(/[^\w.-]+/g, "_").replace(/^_+/, "") || "video.mp4";
  return `library/import_${stamp}_${i}_${clean}`;
}

export interface ShotSpan { inMs: number; outMs: number }

/** The shots a set of cut times makes of a file, in milliseconds. No cuts —
 *  or no usable duration — is one shot over the whole file. */
export function shotSpans(cutsSec: readonly number[], durationMs: number | null): ShotSpan[] {
  if (!durationMs || durationMs <= 0) return [];
  if (!cutsSec.length) return [{ inMs: 0, outMs: Math.round(durationMs) }];
  return shotsFromCuts([...cutsSec], durationMs / 1000).map((s) => ({
    inMs: Math.round(s.inSec * 1000),
    outMs: Math.min(Math.round(durationMs), Math.round(s.outSec * 1000)),
  })).filter((s) => s.outMs > s.inMs);
}

export interface PlacedFile {
  assetId: string;
  /** the clip label: the file's name */
  label: string;
  /** the measured length; null when the browser could not size it */
  durationMs: number | null;
  /** cut-at-each-shot spans; absent or empty = one clip over the whole file */
  shots?: readonly ShotSpan[] | null;
}

export interface ClipPlan {
  asset_id: string;
  t_start_ms: number;
  duration_ms: number;
  in_ms: number;
  out_ms: number | null;
  label: string;
}

/** A file the browser could not size still lands, at this length, and the
 *  importer says so — the same fallback the timeline's own drop uses. */
export const UNSIZED_MS = 4000;

/**
 * Lay the files end to end, in order, starting at `startMs`. A file with shots
 * becomes one clip per shot (same asset, each with its own window); a file
 * without becomes one clip over its whole length. Labels number the shots of
 * a split file so the lane can tell them apart.
 */
export function planImportClips(files: readonly PlacedFile[], startMs = 0): ClipPlan[] {
  const out: ClipPlan[] = [];
  let t = Math.max(0, Math.round(startMs));
  for (const f of files) {
    const shots = (f.shots ?? []).filter((s) => s.outMs > s.inMs);
    if (shots.length > 1) {
      shots.forEach((s, i) => {
        const dur = s.outMs - s.inMs;
        out.push({ asset_id: f.assetId, t_start_ms: t, duration_ms: dur, in_ms: s.inMs,
                   out_ms: s.outMs, label: `${f.label} · shot ${i + 1}` });
        t += dur;
      });
      continue;
    }
    const dur = f.durationMs && f.durationMs > 0 ? Math.round(f.durationMs) : UNSIZED_MS;
    out.push({ asset_id: f.assetId, t_start_ms: t, duration_ms: dur, in_ms: 0,
               out_ms: f.durationMs && f.durationMs > 0 ? Math.round(f.durationMs) : null,
               label: f.label });
    t += dur;
  }
  return out;
}

/** The timeline's frame from the first video's own size: even numbers (a
 *  yuv420p encode refuses odd ones) and the editor's 1280x720 when unknown. */
export function frameFor(width?: number | null, height?: number | null): { width: number; height: number } {
  if (!width || !height || width < 16 || height < 16) return { width: 1280, height: 720 };
  const even = (n: number) => Math.max(16, Math.round(n / 2) * 2);
  return { width: even(width), height: even(height) };
}

export type FilePhase = "waiting" | "cuts" | "uploading" | "saving" | "done" | "failed";

export interface ImportFileState {
  name: string;
  bytes: number;
  phase: FilePhase;
  /** 0..1 within the phase */
  progress: number;
  /** how many shots the file was split into, once known */
  shots?: number;
  /** a file that could not be sized landed at UNSIZED_MS */
  unsized?: boolean;
  error?: string;
}

export type ImportPhase = "idle" | "creating" | "files" | "placing" | "done" | "failed";

export interface ImportState {
  phase: ImportPhase;
  files: ImportFileState[];
  projectId?: string;
  episodeId?: string;
  clips?: number;
  error?: string;
}

/** The line under a file in the progress list, in plain words. */
export function filePhaseLabel(f: ImportFileState): string {
  const pct = `${Math.round(Math.max(0, Math.min(1, f.progress)) * 100)}%`;
  switch (f.phase) {
    case "waiting": return "Waiting";
    case "cuts": return `Finding the cuts… ${pct}`;
    case "uploading": return `Copying… ${pct}`;
    case "saving": return "Adding to the library";
    case "done":
      return f.shots && f.shots > 1 ? `Ready, ${f.shots} shots` : f.unsized ? "Ready, length unknown" : "Ready";
    case "failed": return f.error ? `Failed: ${f.error}` : "Failed";
  }
}

/** Overall 0..1 for the dialog's bar: each file weighs the same, cut finding
 *  a fifth of it and the copy the rest. */
export function overallProgress(s: ImportState): number {
  if (s.phase === "done") return 1;
  if (!s.files.length) return 0;
  const per = s.files.map((f) => {
    switch (f.phase) {
      case "waiting": return 0;
      case "cuts": return 0.2 * f.progress;
      case "uploading": return 0.2 + 0.75 * f.progress;
      case "saving": return 0.97;
      case "done": case "failed": return 1;
    }
  });
  const files = per.reduce((a, b) => a + b, 0) / s.files.length;
  return s.phase === "placing" ? Math.max(files, 0.98) : Math.min(files, 0.98);
}

/* ═════════════════════════════════════════════════════════════ runner ══ */

export type UploadKind = "image" | "video" | "audio";
/** What a picked file is registered as. */
export function uploadKindOf(f: { name: string; type?: string }): UploadKind | null {
  const t = f.type ?? "";
  if (t.startsWith("image/") || /\.(png|jpe?g|webp|gif|avif)$/i.test(f.name)) return "image";
  if (isVideoFile(f)) return "video";
  if (t.startsWith("audio/") || /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(f.name)) return "audio";
  return null;
}

export interface UploadedFile { id: string; name: string; kind: UploadKind; key: string }

/**
 * Upload files into a project that is not the one in the address bar — the
 * projects home attaches references, sheets and songs to a project it has just
 * created. Same rule as the import: the bytes go to the project's folder and
 * the row to its own store.
 */
export async function uploadToProject(
  projectId: string, files: readonly File[], tag: string,
  onProgress?: (done: number, total: number) => void,
): Promise<UploadedFile[]> {
  const [{ localStoreFor, writeLocalMedia }, { localFrom }, { probedUploadMeta },
         { registerAsset }] = await Promise.all([
    import("./localPlane.ts"), import("./localQuery.ts"),
    import("./mediaProbe.ts"), import("./db/assets.ts"),
  ]);
  const local = localStoreFor(projectId);
  if (!local) throw new Error(`project ${projectId} is not on this machine`);
  const from = (t: string): any => localFrom(local, t);
  const stamp = Date.now();
  const out: UploadedFile[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const kind = uploadKindOf(f);
    if (!kind) continue;
    const key = importKey(f.name, stamp, i).replace("library/import_", `library/${tag}_`);
    const prog = (p: number) => onProgress?.(i + p, files.length);
    await writeLocalMedia(projectId, key, f, prog);
    const asset = await registerAsset({
      b2_key: key, kind, project_id: projectId, content_type: f.type || undefined, bytes: f.size,
      tags: ["library", tag], ...(await probedUploadMeta(f)),
    }, from);
    out.push({ id: asset.id, name: f.name, kind, key });
  }
  onProgress?.(files.length, files.length);
  return out;
}

export interface ImportOptions {
  title: string;
  medium: "film" | "series" | "music_video";
  /** one clip per shot (default on) instead of one per file */
  splitShots: boolean;
  signal?: AbortSignal;
}

export interface ImportResult {
  projectId: string;
  episodeId: string;
  clips: number;
  assetIds: string[];
}

/**
 * Run the whole import. `onState` gets a fresh object on every change. Throws
 * on a failure that stops the import (no project, no episode, every file
 * failed); a single file that fails is reported in its own row and the rest
 * carry on.
 */
export async function runVideoImport(
  picked: readonly File[],
  opts: ImportOptions,
  onState: (s: ImportState) => void,
): Promise<ImportResult> {
  const files = orderImportFiles(picked.filter((f) => isVideoFile(f)));
  if (!files.length) throw new Error("none of those files is a video");
  let state: ImportState = {
    phase: "creating",
    files: files.map((f) => ({ name: f.name, bytes: f.size, phase: "waiting", progress: 0 })),
  };
  const emit = (patch: Partial<ImportState>) => { state = { ...state, ...patch }; onState(state); };
  const setFile = (i: number, patch: Partial<ImportFileState>) => {
    const next = state.files.slice();
    next[i] = { ...next[i], ...patch };
    emit({ files: next });
  };
  const cancelled = () => { if (opts.signal?.aborted) throw new DOMException("cancelled", "AbortError"); };
  emit({});

  const [{ createProject, mainEpisode }, { localStoreFor, writeLocalMedia },
         { localFrom }, { probedUploadMeta }, { registerAsset },
         { detectSceneCuts }, { invalidateTables }] = await Promise.all([
    import("./db/projects.ts"), import("./localPlane.ts"),
    import("./localQuery.ts"), import("./mediaProbe.ts"),
    import("./db/assets.ts"), import("./sceneCuts.ts"), import("../hooks/useLiveQuery.ts"),
  ]);

  try {
    const project = await createProject({
      medium: opts.medium,
      title: opts.title.trim() || titleFromFiles(files),
      settings: { imported_video: true },
    });
    const ep = await mainEpisode(project.id);
    if (!ep) throw new Error("the project has no episode to put the video in");
    emit({ projectId: project.id, episodeId: ep.id, phase: "files" });

    const local = localStoreFor(project.id);
    if (!local) throw new Error("the new project did not open");
    const from = (t: string): any => localFrom(local, t);

    const stamp = Date.now();
    const placed: PlacedFile[] = [];
    let first: { width?: number; height?: number } | null = null;
    for (let i = 0; i < files.length; i++) {
      cancelled();
      const file = files[i];
      try {
        // 1. cuts, on the file while it is still on this machine
        let cuts: number[] = [];
        if (opts.splitShots) {
          setFile(i, { phase: "cuts", progress: 0 });
          try {
            const res = await detectSceneCuts(file, {
              signal: opts.signal,
              onProgress: (p) => setFile(i, {
                phase: "cuts",
                progress: p.phase === "reading" ? 0 : p.phase === "sampling"
                  ? 0.9 * (p.total ? p.done / p.total : 0) : 0.9 + 0.1 * (p.total ? p.done / p.total : 1),
              }),
            });
            cuts = res.cuts;
          } catch (e) {
            if ((e as DOMException)?.name === "AbortError") throw e;
            // A file the browser cannot sample still imports, as one clip.
            cuts = [];
          }
        }
        // 2. measure, then copy into the project's own folder
        const meta = await probedUploadMeta(file);
        if (!first) first = meta;
        setFile(i, { phase: "uploading", progress: 0 });
        const key = importKey(file.name, stamp, i);
        const onProgress = (p: number) => setFile(i, { phase: "uploading", progress: p });
        await writeLocalMedia(project.id, key, file, onProgress);
        cancelled();
        // 3. register
        setFile(i, { phase: "saving", progress: 1 });
        const asset = await registerAsset({
          b2_key: key, kind: "video", project_id: project.id,
          content_type: file.type || "video/mp4", bytes: file.size, tags: ["library", "imported"],
          ...meta,
        }, from);
        const durationMs = meta.duration_ms ?? null;
        const shots = opts.splitShots ? shotSpans(cuts, durationMs) : [];
        placed.push({ assetId: asset.id, label: file.name, durationMs, shots });
        setFile(i, { phase: "done", progress: 1, shots: Math.max(1, shots.length), unsized: !durationMs });
      } catch (e) {
        if ((e as DOMException)?.name === "AbortError") throw e;
        setFile(i, { phase: "failed", error: String((e as Error)?.message ?? e).replace(/^Error:\s*/, "").slice(0, 140) });
      }
    }
    if (!placed.length) throw new Error("no file could be imported");

    // 4. the Main cut, with the standard lanes, sized to the first video
    emit({ phase: "placing" });
    const { data: existing } = await from("timelines").select("*").eq("episode_id", ep.id);
    let tl = (existing ?? []).find((t: { name: string }) => t.name === "Main") ?? (existing ?? [])[0];
    if (!tl) {
      const frame = frameFor(first?.width, first?.height);
      const { data, error } = await from("timelines")
        .insert({ episode_id: ep.id, name: "Main", fps: 24, ...frame }).select().single();
      if (error) throw error;
      tl = data;
    }
    const { STD_LANES } = await import("./db/timeline.ts");
    const { data: tracks } = await from("tracks").select("*").eq("timeline_id", tl.id);
    const have = new Set((tracks ?? []).map((t: { kind: string; idx: number }) => `${t.kind}:${t.idx}`));
    const missing = STD_LANES.filter((l) => !have.has(`${l.kind}:${l.idx}`));
    if (missing.length) {
      const { error } = await from("tracks").insert(missing.map((l) => ({ timeline_id: tl.id, ...l })));
      if (error) throw error;
    }
    const { data: lanes } = await from("tracks").select("*").eq("timeline_id", tl.id);
    const v1 = (lanes ?? []).find((t: { kind: string; idx: number }) => t.kind === "video" && t.idx === 0);
    if (!v1) throw new Error("the cut has no picture lane");
    const { data: onLane } = await from("clips").select("t_start_ms,duration_ms").eq("track_id", v1.id);
    const end = (onLane ?? []).reduce(
      (m: number, c: { t_start_ms: number; duration_ms: number }) => Math.max(m, c.t_start_ms + c.duration_ms), 0);
    const plan = planImportClips(placed, end);
    if (plan.length) {
      const { error } = await from("clips").insert(plan.map((c) => ({ track_id: v1.id, ...c })));
      if (error) throw error;
    }
    invalidateTables(["projects", "assets", "timelines", "tracks", "clips"]);
    emit({ phase: "done", clips: plan.length });
    return { projectId: project.id, episodeId: ep.id, clips: plan.length, assetIds: placed.map((p) => p.assetId) };
  } catch (e) {
    const msg = (e as DOMException)?.name === "AbortError" ? "Stopped"
      : String((e as Error)?.message ?? e).replace(/^Error:\s*/, "").slice(0, 180);
    emit({ phase: "failed", error: msg });
    throw e;
  }
}
