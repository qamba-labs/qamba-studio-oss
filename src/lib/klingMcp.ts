// Kling's subscription, through the official MCP client (`kling-plugin`).
//
// The API key and this login spend different balances. The key is the
// developer API (`api-singapore.klingai.com`). This one is `kling-plugin
// login`: browser OAuth onto https://kling.ai/mcp, which draws the credits
// on the Kling account itself. A missing API key does not select it, and a
// signed-in subscription does not turn the API rows on.
//
// The CLI is the only login Kling documents for that server. It stores the
// token in its own file. This module never reads that file.

import { invoke, invokeStrict, isDesktop } from "./desktop.ts";
import type { FalShot } from "./falVideo.ts";
import type { Job, ModelCatalogRow } from "./db/types.ts";
import type { JobIO } from "./jobIO.ts";
import type { ByokResult, RunHooks } from "./byokRender.ts";
import { grokBlockPrompt } from "./grokMaster.ts";
import {
  klingAspect, klingImageCall, klingSeconds, klingVideoCall,
  type KlingVideoModel,
} from "./klingMedia.ts";

export const KLING_MCP_VIDEO = "kling-mcp-4.0";
export const KLING_MCP_FLASH = "kling-mcp-4.0-flash";
export const KLING_MCP_IMAGE = "kling-mcp-image-4.0";

const ENABLED_KEY = "qamba.klingMcp";

const VIDEO: Record<string, { api: KlingVideoModel; mcp: string }> = {
  [KLING_MCP_VIDEO]: { api: "kling-4.0", mcp: "kling-video-v4_0" },
  [KLING_MCP_FLASH]: { api: "kling-4.0-flash", mcp: "kling-video-v4_0_flash" },
};

function enabledStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readEnabled(s: Pick<Storage, "getItem"> | null): boolean {
  try { return s?.getItem(ENABLED_KEY) === "on"; } catch { return false; }
}

let enabled = readEnabled(enabledStorage());
const enabledListeners = new Set<() => void>();

/** Whether this machine has turned the Kling subscription on. Off until someone says so. */
export function klingMcpEnabled(): boolean {
  return enabled;
}

export function setKlingMcpEnabled(
  on: boolean,
  store?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
): void {
  enabled = on;
  const s = store ?? enabledStorage();
  try {
    if (on) s?.setItem(ENABLED_KEY, "on");
    else s?.removeItem(ENABLED_KEY);
  } catch { /* a private window keeps the choice for this session */ }
  for (const cb of enabledListeners) cb();
}

export function subscribeKlingMcpEnabled(cb: () => void): () => void {
  enabledListeners.add(cb);
  return () => { enabledListeners.delete(cb); };
}

export interface KlingMcpStatus {
  installed: boolean;
  path: string;
  version: string;
  loggedIn: boolean;
  /** The account id `who_am_i` reported. Never a token. */
  account: string;
}

export const EMPTY_KLING_MCP: KlingMcpStatus = {
  installed: false, path: "", version: "", loggedIn: false, account: "",
};

const listeners = new Set<() => void>();
let status: KlingMcpStatus = EMPTY_KLING_MCP;
let fetchedAt = 0;

export function klingMcpSnapshot(): KlingMcpStatus {
  return status;
}

export function subscribeKlingMcp(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function publish(next: KlingMcpStatus) {
  status = next;
  fetchedAt = Date.now();
  for (const cb of listeners) cb();
}

export function klingMcpProbed(): boolean {
  return fetchedAt > 0;
}

/** `who_am_i` stdout. Logged in only when it names a user. */
export function parseKlingMcpAccount(stdout: string): { loggedIn: boolean; account: string } {
  const key = stdout.indexOf("\"userId\"");
  if (key < 0) return { loggedIn: false, account: "" };
  let rest = stdout.slice(key + "\"userId\"".length).trimStart().replace(/^:/, "").trimStart();
  if (rest.startsWith("\"")) {
    const end = rest.indexOf("\"", 1);
    const id = end > 1 ? rest.slice(1, end) : "";
    return id ? { loggedIn: true, account: id } : { loggedIn: false, account: "" };
  }
  const id = /^[0-9]+/.exec(rest)?.[0] ?? "";
  return id ? { loggedIn: true, account: id } : { loggedIn: false, account: "" };
}

/** An https result, preferring the copy without a watermark. */
export function klingMcpResultUrl(stdout: string, kind: "image" | "video"): string | null {
  const blobs: unknown[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{") && !t.startsWith("[")) continue;
    try { blobs.push(JSON.parse(t)); } catch { /* a log line, not a result */ }
  }
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { blobs.push(JSON.parse(stdout.slice(start, end + 1))); } catch { /* partial */ }
  }
  const clean: string[] = [];
  const plain: string[] = [];
  const walk = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const o = v as Record<string, unknown>;
    const type = String(o.contentType ?? o.content_type ?? "").toLowerCase();
    if (!type || type === kind) {
      const bare = o.urlWithoutWatermark ?? o.url_without_watermark;
      const url = o.url;
      if (typeof bare === "string" && bare.startsWith("https://")) clean.push(bare);
      else if (typeof url === "string" && url.startsWith("https://")) plain.push(url);
    }
    for (const child of Object.values(o)) walk(child);
  };
  blobs.forEach(walk);
  return clean[0] ?? plain[0] ?? null;
}

export interface KlingMcpPlan {
  tool: "text_to_video" | "image_to_video" | "omni_ref_video" | "text_to_image" | "image_to_image";
  model: string;
  prompt: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
  imgResolution?: string;
  image?: string;
  tailImage?: string;
  images: string[];
  videos: string[];
  pollSecs: number;
}

function urls(list?: (string | null)[]): string[] {
  return (list ?? []).filter((u): u is string => !!u);
}

/** The CLI invocation for one shot. Throws before anything is submitted when
 *  the mode cannot carry what was staged — the same refusals as the API. */
export function klingMcpPlan(
  id: string,
  shot: FalShot,
  req: { prompt: string; mode?: string | null; seconds?: number | null; width?: number | null; height?: number | null },
): KlingMcpPlan {
  const video = VIDEO[id];
  if (video) {
    const call = klingVideoCall(video.api, shot, req);
    const mode = req.mode ?? "t2v";
    const base = {
      model: video.mcp, prompt: req.prompt.trim(),
      duration: call.seconds, resolution: call.resolution, pollSecs: 600,
      images: [] as string[], videos: [] as string[],
    };
    if (mode === "t2v") {
      return { ...base, tool: "text_to_video", aspectRatio: klingAspect("t2v", req.width, req.height) };
    }
    if (mode === "i2v" || mode === "flf") {
      return {
        ...base, tool: "image_to_video",
        image: shot.start || undefined,
        tailImage: shot.end || undefined,
      };
    }
    return {
      ...base, tool: "omni_ref_video",
      aspectRatio: klingAspect("omni", req.width, req.height),
      images: urls(shot.images), videos: urls(shot.videos),
    };
  }
  if (id !== KLING_MCP_IMAGE) throw new Error(`${id} is not a Kling subscription model`);
  const call = klingImageCall({
    prompt: req.prompt, mode: req.mode, width: req.width, height: req.height,
    refs: urls(shot.images),
  });
  const refs = urls(shot.images);
  return {
    tool: refs.length ? "image_to_image" : "text_to_image",
    model: "kling-image-v4_0",
    prompt: req.prompt.trim(),
    aspectRatio: klingAspect("image", req.width, req.height),
    imgResolution: call.resolution,
    images: refs,
    videos: [],
    pollSecs: 180,
  };
}

function secondsModel(id: string): KlingVideoModel {
  if (id === KLING_MCP_FLASH || id === "kling-4.0-flash") return "kling-4.0-flash";
  return "kling-4.0";
}

/** Seconds a planned block may ask this model for, API or subscription. */
export function klingMcpBlockSeconds(id: string, startMs: unknown, endMs: unknown): number {
  const start = typeof startMs === "number" ? startMs : 0;
  const end = typeof endMs === "number" ? endMs : 0;
  return klingSeconds(secondsModel(id), (end - start) / 1000);
}

/** Picture refs from a block's plan, in order, voice clips left out. */
function blockRefs(plan: unknown): string[] {
  if (!Array.isArray(plan)) return [];
  const ids: string[] = [];
  for (const entry of plan) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { asset_id?: unknown; purpose?: unknown };
    if (row.purpose === "voice") continue;
    if (typeof row.asset_id !== "string" || !row.asset_id) continue;
    if (!ids.includes(row.asset_id)) ids.push(row.asset_id);
    if (ids.length >= 10) break;
  }
  return ids;
}

export function isKlingEpisodeModel(id: string | null | undefined): boolean {
  return id === "kling-4.0" || id === "kling-4.0-flash"
    || id === KLING_MCP_VIDEO || id === KLING_MCP_FLASH;
}

const row = (
  id: string, name: string, kind: "image" | "video", extra: Partial<ModelCatalogRow>,
): ModelCatalogRow => ({
  id, family: "kling", display_name: name, kind, provider: "kling",
  modes: kind === "video" ? ["t2v", "i2v", "r2v"] : ["t2i", "edit"],
  sizes: null,
  max_seconds: kind === "video" ? (id === KLING_MCP_FLASH ? 20 : 30) : null,
  fps: kind === "video" ? 24 : null,
  frame_base: null, frame_rem: null, dim_step: null,
  pricing: {
    unit: kind === "video" ? "second" : "image", usd: 0, estimate: true,
    note: "Billed as credits on the Kling subscription, not the API key.",
  },
  capabilities: {
    byok: true, via: "kling-mcp",
    ...(kind === "video"
      ? { multiRef: 10, refVideos: id === KLING_MCP_FLASH ? 5 : 5, ...(id === KLING_MCP_VIDEO ? { flf: true } : {}) }
      : { multiRef: 10, edit: true }),
    note: "Your Kling subscription, connected through Kling's MCP.",
  },
  enabled: true,
  sort: kind === "video" ? (id === KLING_MCP_FLASH ? 35 : 34) : 63,
  ...extra,
});

const ROWS: Record<string, ModelCatalogRow> = {
  [KLING_MCP_VIDEO]: row(KLING_MCP_VIDEO, "Kling 4.0 · subscription", "video", {
    modes: ["t2v", "i2v", "flf", "r2v"],
  }),
  [KLING_MCP_FLASH]: row(KLING_MCP_FLASH, "Kling 4.0 Flash · subscription", "video", {}),
  [KLING_MCP_IMAGE]: row(KLING_MCP_IMAGE, "Kling Image 4.0 · subscription", "image", {}),
};

export function klingMcpRow(id: string): ModelCatalogRow | null {
  return ROWS[id] ?? null;
}

export function klingMcpSpec(id: string): { adapter: "kling-mcp"; model: string } | null {
  const video = VIDEO[id];
  if (video) return { adapter: "kling-mcp", model: video.mcp };
  if (id === KLING_MCP_IMAGE) return { adapter: "kling-mcp", model: "kling-image-v4_0" };
  return null;
}

export function klingMcpMediaRows(st: KlingMcpStatus, probed: boolean): ModelCatalogRow[] {
  const block = !probed ? null
    : !st.installed
      ? { desktop: "blocked" as const, desktopWhy: "the kling-plugin command is not installed", desktopFix: "keys" as const }
      : !st.loggedIn
        ? { desktop: "blocked" as const, desktopWhy: "Kling subscription is not signed in — connect it under API keys", desktopFix: "keys" as const }
        : null;
  return Object.values(ROWS).map((r) => (
    block ? { ...r, capabilities: { ...r.capabilities, ...block } } : r
  ));
}

export function withKlingMcpRows(
  rows: ModelCatalogRow[], on: boolean, st: KlingMcpStatus, probed: boolean,
): ModelCatalogRow[] {
  if (!on) return rows;
  return [...rows, ...klingMcpMediaRows(st, probed)];
}

export async function refreshKlingMcp(force = false): Promise<KlingMcpStatus> {
  if (!isDesktop()) return status;
  if (!force && fetchedAt && Date.now() - fetchedAt < 30_000) return status;
  const next = await invoke<KlingMcpStatus>("kling_mcp_status");
  publish(next ?? EMPTY_KLING_MCP);
  return status;
}

export async function klingMcpReady(): Promise<boolean> {
  const s = await refreshKlingMcp();
  return s.installed && s.loggedIn;
}

export interface KlingMcpRunResult {
  code: number;
  stdout: string;
  stderr: string;
  mediaB64: string | null;
  mediaType: string | null;
  resultUrl: string | null;
}

/** Run one generation. The Rust side builds the argv and never reads the login file. */
export async function klingMcpRun(plan: KlingMcpPlan): Promise<KlingMcpRunResult> {
  return await invokeStrict<KlingMcpRunResult>("kling_mcp_run", { req: plan });
}

export async function klingMcpGenerate(req: {
  row: { id: string };
  prompt: string;
  mode?: string | null;
  seconds?: number | null;
  width?: number | null;
  height?: number | null;
  shot?: FalShot;
  refUrls?: string[];
}): Promise<{
  kind: "image" | "video";
  b64?: string;
  url?: string;
  contentType: string;
  costUsd: number;
  meta: Record<string, unknown>;
}> {
  if (!klingMcpEnabled()) {
    throw new Error("Kling subscription is turned off. Turn it on under API keys.");
  }
  if (!(await klingMcpReady())) {
    throw new Error("Kling subscription is not connected. Connect it under API keys.");
  }
  const shot = req.shot ?? { images: req.refUrls ?? [] };
  const plan = klingMcpPlan(req.row.id, shot, req);
  const run = await klingMcpRun(plan);
  const kind = plan.tool.endsWith("image") ? "image" as const : "video" as const;
  const url = run.resultUrl ?? klingMcpResultUrl(run.stdout, kind);
  if (!run.mediaB64 && !url) {
    throw new Error(run.stderr.trim() || run.stdout.trim() || `kling-plugin exited ${run.code}`);
  }
  return {
    kind,
    b64: run.mediaB64 ?? undefined,
    url: run.mediaB64 ? undefined : url ?? undefined,
    contentType: run.mediaType ?? (kind === "video" ? "video/mp4" : "image/png"),
    costUsd: 0,
    meta: {
      provider: "kling", via: "kling-mcp", hosted_model: plan.model,
      mode: req.mode ?? "t2v", resolution: plan.resolution ?? plan.imgResolution,
      seconds: plan.duration, cost_estimate: false,
    },
  };
}

export async function klingMcpLogin(): Promise<{ code: number; stdout: string; stderr: string }> {
  return await invokeStrict("kling_mcp_login");
}

/** Why the subscription cannot run, once it has been checked. Null is usable. */
export function klingMcpWhy(on: boolean, st: KlingMcpStatus, probed: boolean): string | null {
  if (!on || !probed) return null;
  if (!st.installed) return "the kling-plugin command is not installed";
  if (!st.loggedIn) return "Kling subscription is not signed in — connect it under API keys";
  return null;
}

interface BlockRow {
  id: string;
  storyboard_id?: string;
  beat_ids?: string[] | null;
  t_start_ms?: number | null;
  t_end_ms?: number | null;
  ref_plan?: unknown;
  params?: { width?: number; height?: number } | null;
}

/**
 * Draw one planned block on Kling and make that clip its take.
 *
 * The id decides the balance: `kling-4.0` spends the API key, and
 * `kling-mcp-4.0` spends the subscription. Both would otherwise fall
 * through the Python master pass to MiniMax H3, because neither id is a
 * checkpoint.
 */
export async function runKlingMasterPass(
  job: Job, hooks: RunHooks = {}, io?: JobIO,
): Promise<ByokResult> {
  const modelId = job.model_id ?? "";
  if (!isKlingEpisodeModel(modelId)) {
    throw new Error(`${modelId || "this model"} is not a Kling video model`);
  }
  const payload = (job.payload ?? {}) as {
    block_id?: string;
    dims?: { w?: number; h?: number };
  };
  const blockId = payload.block_id;
  if (!blockId) throw new Error("this Kling block has no block id");
  const db = io ?? (await import("./jobIO.ts")).OPEN_PROJECT_IO;

  const loaded = await db.from("generation_blocks").select("*")
    .eq("id", blockId).maybeSingle();
  if (loaded.error) throw new Error(loaded.error.message);
  const block = loaded.data as BlockRow | null;
  if (!block) throw new Error("this block is not in the storyboard any more");

  const ids = block.beat_ids ?? [];
  let beats: { id?: string; camera?: string | null; action?: string | null; dialogue?: { line?: string | null }[] | null }[] = [];
  if (ids.length) {
    const got = await db.from("beats").select("id,camera,action,dialogue")
      .in("id", ids);
    if (got.error) throw new Error(got.error.message);
    const order = new Map(ids.map((id, i) => [id, i]));
    beats = ((got.data ?? []) as typeof beats)
      .slice()
      .sort((a, b) => (order.get(a.id ?? "") ?? 0) - (order.get(b.id ?? "") ?? 0));
  }
  const prompt = grokBlockPrompt(beats);
  if (!prompt) throw new Error("this block has no shot text to send to Kling");

  const refs = blockRefs(block.ref_plan);
  const dims = payload.dims ?? {};
  const width = dims.w || block.params?.width;
  const height = dims.h || block.params?.height;
  const { runByokJob } = await import("./byokRender.ts");
  const res = await runByokJob({
    ...job,
    model_id: modelId,
    payload: {
      model_id: modelId,
      prompt,
      seconds: klingMcpBlockSeconds(modelId, block.t_start_ms, block.t_end_ms),
      ...(width && height ? { width, height } : {}),
      ...(refs.length ? { ref_asset_ids: refs, mode: "r2v" } : { mode: "t2v" }),
      project_id: job.project_id,
    },
  }, hooks, db);
  const asset = res.assets[0];
  if (!asset) throw new Error("Kling returned no video");

  const taken = await db.from("block_takes").insert({
    block_id: blockId,
    job_id: job.id,
    asset_id: asset.id,
    kind: "master",
    state: "kept",
  }).select("id").single();
  if (taken.error || !taken.data) {
    throw new Error(taken.error?.message ?? "could not record the take");
  }
  const takeId = (taken.data as { id: string }).id;
  const marked = await db.from("generation_blocks").update({
    status: "generated",
    active_take_id: takeId,
  }).eq("id", blockId);
  if (marked.error) throw new Error(marked.error.message);

  if (block.storyboard_id) {
    const siblings = await db.from("generation_blocks")
      .select("id,status,active_take_id")
      .eq("storyboard_id", block.storyboard_id);
    if (siblings.error) throw new Error(siblings.error.message);
    const rows = (siblings.data ?? []) as {
      id: string; status?: string; active_take_id?: string | null;
    }[];
    const done = rows.every((s) =>
      s.id === blockId
      || !!s.active_take_id
      || s.status === "generated"
      || s.status === "stale");
    if (rows.length > 0 && done) {
      const queued = await db.from("jobs").insert({
        kind: "assemble_cut",
        status: "queued",
        lane: "local",
        priority: 25,
        project_id: job.project_id,
        episode_id: job.episode_id,
        payload: { storyboard_id: block.storyboard_id },
      });
      if (queued.error) throw new Error(queued.error.message);
    }
  }
  const { invalidateTables } = await import("../hooks/useLiveQuery.ts");
  invalidateTables(["generation_blocks", "block_takes", "jobs", "assets"]);
  return res;
}
