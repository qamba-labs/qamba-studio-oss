// The Grok CLI on this machine (`grok`, signed in with `grok login`), not the
// xAI HTTP API. It is an option on the API keys tab. While that option is on,
// the director, image, and video pickers offer Grok CLI as its own choice.
// A missing xAI key does not select it.
//
// THE DIRECTOR STILL OWNS THE TOOL LOOP. The CLI is an agent with its own
// tools, so a director turn disallows those and asks for one JSON object
// (`content` plus `tool_calls`) that this file turns back into the shape the
// loop already reads. Image and video are the opposite: those turns allow
// only `image_gen`, `image_edit` or `reference_to_video`, and the picture or
// clip is the file path the tool result names.

import { invoke, invokeStrict, isDesktop } from "./desktop.ts";
import type { ChatTurnReq } from "./localDirector.ts";
import type { TurnMessage } from "./byokChat.ts";
import type { ModelCatalogRow } from "./db/types.ts";
import { grokDuration, grokVideoAspect, grokVideoResolution } from "./grokMedia.ts";

/** Image and video rows the pickers add while Grok CLI is turned on. */
export const GROK_CLI_IMAGE_ID = "grok-cli-image";
export const GROK_CLI_VIDEO_ID = "grok-cli-video";

const ENABLED_KEY = "qamba.grokCli";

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

/** Whether this machine has turned Grok CLI on. Off until someone says so. */
export function grokCliEnabled(): boolean {
  return enabled;
}

export function setGrokCliEnabled(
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

export function subscribeGrokCliEnabled(cb: () => void): () => void {
  enabledListeners.add(cb);
  return () => { enabledListeners.delete(cb); };
}

export interface GrokCliStatus {
  installed: boolean;
  path: string;
  version: string;
  loggedIn: boolean;
  /** "grok.com" when `grok models` says so. Never a token. */
  account: string;
  defaultModel: string;
  models: string[];
}

export const EMPTY_GROK_CLI: GrokCliStatus = {
  installed: false, path: "", version: "", loggedIn: false,
  account: "", defaultModel: "", models: [],
};

const listeners = new Set<() => void>();
let status: GrokCliStatus = EMPTY_GROK_CLI;
let fetchedAt = 0;

export function grokCliSnapshot(): GrokCliStatus {
  return status;
}

export function subscribeGrokCli(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function publish(next: GrokCliStatus) {
  status = next;
  fetchedAt = Date.now();
  for (const cb of listeners) cb();
}

/** What `grok models` prints. Pure. */
export function parseGrokModels(text: string): Pick<GrokCliStatus, "loggedIn" | "account" | "defaultModel" | "models"> {
  const loggedIn = /you are logged in/i.test(text);
  const account = /logged in with\s+(\S+)/i.exec(text)?.[1]?.replace(/\.$/, "") ?? "";
  const def = /default model:\s*(\S+)/i.exec(text)?.[1] ?? "";
  const models: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*[*+-]\s+(\S+)/.exec(line);
    if (m && !m[1].startsWith("(")) models.push(m[1]);
  }
  return { loggedIn, account, defaultModel: def || models[0] || "", models };
}

/** One headless JSON result. `structured_output` is set when `--json-schema` was. */
export function parseGrokResult(stdout: string): {
  text: string;
  structured: { content?: string; tool_calls?: { name?: string; arguments?: unknown }[] } | null;
  costUsd: number | null;
  prompt: number;
  completion: number;
  cached: number;
  error: string | null;
} {
  const trimmed = stdout.trim();
  let obj: Record<string, unknown> | null = null;
  if (trimmed.startsWith("{")) {
    try { obj = JSON.parse(trimmed) as Record<string, unknown>; } catch { obj = null; }
  }
  if (!obj) {
    const lines = trimmed.split("\n").filter((l) => l.startsWith("{"));
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const row = JSON.parse(lines[i]) as Record<string, unknown>;
        if (row.type === "result") { obj = row; break; }
      } catch { /* keep looking */ }
    }
  }
  if (!obj) return { text: trimmed, structured: null, costUsd: null, prompt: 0, completion: 0, cached: 0, error: null };
  const usage = (obj.usage ?? {}) as Record<string, number>;
  const prompt = num(usage.inputTokens ?? usage.input_tokens);
  const completion = num(usage.outputTokens ?? usage.output_tokens);
  const cached = num(usage.cacheReadTokens ?? usage.cache_read_input_tokens);
  const cost = obj.total_cost_usd;
  const structured = (obj.structured_output ?? obj.structuredOutput ?? null) as
    { content?: string; tool_calls?: { name?: string; arguments?: unknown }[] } | null;
  const err = obj.is_error ? String(obj.result ?? obj.error ?? "grok failed") : null;
  const text = typeof obj.text === "string" ? obj.text
    : typeof obj.result === "string" ? obj.result : "";
  return {
    text, structured: structured && typeof structured === "object" ? structured : null,
    costUsd: typeof cost === "number" && cost > 0 ? cost : null,
    prompt, completion, cached, error: err,
  };
}

/** Absolute media paths named by an `image_gen` / `reference_to_video` result. */
export function mediaPathsFromStream(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.includes("\"path\"")) continue;
    let obj: unknown;
    try { obj = JSON.parse(line); } catch { continue; }
    walk(obj, out);
  }
  return out;
}

function walk(node: unknown, out: string[]) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const x of node) walk(x, out); return; }
  const rec = node as Record<string, unknown>;
  if (typeof rec.path === "string" && rec.path.startsWith("/") && /\.(jpe?g|png|webp|mp4|webm)$/i.test(rec.path)) {
    out.push(rec.path);
  }
  for (const v of Object.values(rec)) walk(v, out);
}

const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : 0);

const CHAT_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    content: { type: "string" },
    tool_calls: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["name", "arguments"],
      },
    },
  },
  required: ["content", "tool_calls"],
});

interface FnTool {
  function?: { name?: string; description?: string; parameters?: unknown };
}

/** The prompt file a director turn sends. The CLI must not use its own tools. */
export function grokChatPrompt(req: ChatTurnReq): string {
  const tools = (req.tools ?? []) as FnTool[];
  const lines = [req.system.trim()];
  if (tools.length) {
    lines.push(
      "",
      "Reply ONLY as the JSON object you were given a schema for.",
      "Put the reply in content. When you need a studio tool, add one tool_calls entry",
      "and leave content empty. Do not call any built-in Grok tool.",
      "",
      "Studio tools:",
    );
    for (const t of tools) {
      const name = t.function?.name ?? "";
      if (!name) continue;
      lines.push(`- ${name}: ${t.function?.description ?? ""}`);
      lines.push(`  parameters: ${JSON.stringify(t.function?.parameters ?? {})}`);
    }
  }
  lines.push("", "Conversation:");
  for (const m of req.messages as { role?: string; content?: string; tool_calls?: { function?: { name?: string; arguments?: unknown } }[] }[]) {
    if (m.role === "tool") {
      lines.push(`tool result: ${m.content ?? ""}`);
      continue;
    }
    if (m.tool_calls?.length) {
      lines.push("assistant tool_calls: " + m.tool_calls.map((c) =>
        `${c.function?.name} ${JSON.stringify(c.function?.arguments ?? {})}`).join("; "));
      continue;
    }
    lines.push(`${m.role ?? "user"}: ${m.content ?? ""}`);
  }
  return lines.join("\n");
}

export function grokImagePrompt(opts: {
  prompt: string; aspect: string | null; resolution: string; editPaths: string[];
}): string {
  if (opts.editPaths.length) {
    return [
      "Call image_edit exactly once, then stop.",
      `prompt: ${opts.prompt}`,
      `image files: ${opts.editPaths.join(", ")}`,
      opts.aspect ? `aspect_ratio: ${opts.aspect}` : "",
    ].filter(Boolean).join("\n");
  }
  return [
    "Call image_gen exactly once, then stop.",
    `prompt: ${opts.prompt}`,
    opts.aspect ? `aspect_ratio: ${opts.aspect}` : "aspect_ratio: auto",
  ].join("\n");
}

export function grokVideoPrompt(opts: {
  prompt: string; aspect: string | null; resolution: string; seconds: number;
  firstFrame: string | null; lastFrame: string | null; images: string[];
}): string {
  const lines = [
    "Call reference_to_video exactly once, then stop.",
    `prompt: ${opts.prompt || "Animate the first frame."}`,
    `duration: ${opts.seconds}`,
    `resolution_name: ${opts.resolution}`,
    `aspect_ratio: ${opts.aspect || "16:9"}`,
  ];
  if (opts.firstFrame) lines.push(`first_frame: ${opts.firstFrame}`);
  if (opts.lastFrame) lines.push(`last_frame: ${opts.lastFrame}`);
  if (opts.images.length) lines.push(`images: ${opts.images.join(", ")}`);
  return lines.join("\n");
}

/**
 * A prompt a person can paste into Grok or Cursor when this machine has no
 * xAI key to render the clip itself.
 *
 * It names the model, the length, the frame, and every picture, then the
 * same `reference_to_video` call the CLI would make and the JSON body the
 * API would take. A missing url is said as missing rather than invented.
 */
export interface CliManualFile {
  /** Where the file sits in the `reference_to_video` call. */
  slot: "first_frame" | "last_frame" | "image";
  role: string;
  label?: string | null;
  /** Absolute path on this machine, or null when the file is not here. */
  path: string | null;
}

/**
 * A note a person pastes into the Grok CLI to make one clip by hand.
 *
 * The CLI's video tool takes absolute paths, reads those files itself, and
 * writes the mp4 where it is told. A loopback url is not a path, so a missing
 * file is named as missing rather than replaced with one.
 */
export function cliManualPrompt(opts: {
  prompt: string;
  change?: string | null;
  seconds?: number | null;
  width?: number | null;
  height?: number | null;
  files: CliManualFile[];
  outputPath: string | null;
  sourceVideo?: { label?: string | null; path: string | null } | null;
}): string {
  const seconds = grokDuration(opts.seconds);
  const resolution = grokVideoResolution(opts.width, opts.height);
  const aspect = grokVideoAspect(opts.width, opts.height) ?? "16:9";
  const prompt = opts.prompt.trim() || "Animate the reference images.";
  const change = opts.change?.trim() ?? "";
  const ordered = [
    ...opts.files.filter((f) => f.slot === "first_frame"),
    ...opts.files.filter((f) => f.slot === "image"),
    ...opts.files.filter((f) => f.slot === "last_frame"),
  ];
  const kind = (slot: CliManualFile["slot"]) =>
    slot === "first_frame" ? "first frame" : slot === "last_frame" ? "last frame" : "image";
  const named = (f: CliManualFile) => {
    const who = [kind(f.slot), f.role, f.label?.trim()].filter(Boolean).join(" — ");
    return `${who}: ${f.path || "(no file on this machine)"}`;
  };
  const spoken = change ? `${prompt}\n\nWhat should be different: ${change}` : prompt;
  const tool = grokVideoPrompt({
    prompt: spoken,
    aspect,
    resolution,
    seconds,
    firstFrame: ordered.find((f) => f.slot === "first_frame")?.path ?? null,
    lastFrame: ordered.find((f) => f.slot === "last_frame")?.path ?? null,
    images: ordered.filter((f) => f.slot === "image" && f.path).map((f) => f.path as string),
  });
  const onBucket = [opts.outputPath, opts.sourceVideo?.path, ...opts.files.map((f) => f.path)]
    .some((p) => typeof p === "string" && p.startsWith("s3://"));
  const lines = [
    "Generate this video with the Grok CLI. Paste this whole note into grok.",
    onBucket
      ? "Pass the s3:// paths below to reference_to_video. The CLI can read that bucket."
      : "Pass the absolute paths below to reference_to_video. They are files on this machine.",
    "",
    opts.outputPath
      ? opts.outputPath.startsWith("s3://")
        ? `Write the finished mp4 to this object:\n${opts.outputPath}`
        : `Write the finished mp4 to this exact path, creating the folder if it is not there:\n${opts.outputPath}`
      : "Write the finished mp4 to a file you can find. This project has no local media folder, so a path cannot be named.",
    "",
  ];
  if (opts.sourceVideo) {
    lines.push("Hold this take and change only what is named below.");
    lines.push(`Source video: ${opts.sourceVideo.path || "(no file on this machine)"}`);
    if (opts.sourceVideo.label?.trim()) lines.push(`Take: ${opts.sourceVideo.label.trim()}`);
    lines.push("");
  }
  lines.push(
    `Duration: ${seconds} seconds`,
    `Resolution: ${resolution}`,
    `Aspect ratio: ${aspect}`,
    "",
    "What to generate:",
    prompt,
  );
  if (change) lines.push("", "What should be different this time:", change);
  lines.push(
    "",
    "Where to find the images:",
    ordered.length ? ordered.map((f, i) => `${i + 1}. ${named(f)}`).join("\n") : "No reference images.",
    "",
    tool,
  );
  return lines.join("\n");
}

export function grokHandoffPrompt(opts: {
  prompt: string;
  model?: string | null;
  seconds?: number | null;
  width?: number | null;
  height?: number | null;
  firstFrame?: string | null;
  lastFrame?: string | null;
  images?: (string | null)[];
}): string {
  const model = opts.model || "grok-imagine-video-1.5";
  const seconds = grokDuration(opts.seconds);
  const resolution = grokVideoResolution(opts.width, opts.height);
  const aspect = grokVideoAspect(opts.width, opts.height) ?? "16:9";
  const prompt = opts.prompt.trim() || "Animate the first frame.";
  const images = (opts.images ?? []).filter((u): u is string => !!u);
  const line = (label: string, url?: string | null) =>
    `${label}: ${url || "(none — describe it in the prompt)"}`;
  const body: Record<string, unknown> = {
    model, prompt, duration: seconds, resolution, aspect_ratio: aspect,
  };
  if (opts.firstFrame) body.image = { url: opts.firstFrame };
  if (images.length) body.reference_images = images.map((url) => ({ url }));
  return [
    "Build this video. Paste this into Grok or Cursor and generate it there.",
    "Use Grok Imagine Video. Do not change the prompt, the length, or the pictures.",
    "",
    `Model: ${model}`,
    `Duration: ${seconds} seconds`,
    `Resolution: ${resolution}`,
    `Aspect ratio: ${aspect}`,
    "",
    "Prompt:",
    prompt,
    "",
    line("First frame", opts.firstFrame),
    line("Last frame", opts.lastFrame),
    images.length
      ? "Reference images:\n" + images.map((u, i) => `${i + 1}. ${u}`).join("\n")
      : "Reference images: none",
    "",
    "If you are in the Grok CLI, call reference_to_video once with:",
    grokVideoPrompt({
      prompt, aspect, resolution, seconds,
      firstFrame: opts.firstFrame ?? null,
      lastFrame: opts.lastFrame ?? null,
      images,
    }),
    "",
    "If you are calling the API, POST https://api.x.ai/v1/videos/generations",
    "with this JSON body:",
    JSON.stringify(body, null, 2),
  ].join("\n");
}

export async function refreshGrokCli(force = false): Promise<GrokCliStatus> {
  if (!isDesktop()) return status;
  if (!force && fetchedAt && Date.now() - fetchedAt < 30_000) return status;
  const next = await invoke<GrokCliStatus>("grok_cli_status");
  publish(next ?? EMPTY_GROK_CLI);
  return status;
}

export interface GrokRunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** set when a media tool wrote a file we were allowed to read */
  mediaB64: string | null;
  mediaType: string | null;
}

/** True after `grok_cli_status` has answered once this session. */
export function grokCliProbed(): boolean {
  return fetchedAt > 0;
}

const CLI_IMAGE_ROW: ModelCatalogRow = {
  id: GROK_CLI_IMAGE_ID,
  family: "grok",
  display_name: "Grok CLI · Image",
  kind: "image",
  provider: "xai",
  modes: ["t2i", "edit"],
  sizes: null,
  max_seconds: null,
  fps: null,
  frame_base: null,
  frame_rem: null,
  dim_step: null,
  pricing: {
    unit: "image", usd: 0.06, estimate: true,
    note: "Billed on the grok.com session. The figure is the published Imagine rate.",
  },
  capabilities: {
    byok: true, multiRef: 5, edit: true, via: "grok-cli",
    note: "The grok command on this machine. Up to 5 reference images.",
  },
  enabled: true,
  sort: 62,
};

const CLI_VIDEO_ROW: ModelCatalogRow = {
  id: GROK_CLI_VIDEO_ID,
  family: "grok",
  display_name: "Grok CLI · Video",
  kind: "video",
  provider: "xai",
  modes: ["t2v", "i2v", "flf", "r2v"],
  sizes: null,
  max_seconds: 15,
  fps: 24,
  frame_base: null,
  frame_rem: null,
  dim_step: null,
  pricing: {
    unit: "second", usd: 0.14, estimate: true,
    note: "Billed on the grok.com session. A clip needs an S3 bucket in ~/.grok/config.toml under [tools.zdr_video_output_s3].",
  },
  capabilities: {
    byok: true, multiRef: 14, refAudios: 3, via: "grok-cli",
    note: "The grok command on this machine. Video needs the S3 bucket in ~/.grok/config.toml.",
  },
  enabled: true,
  sort: 30,
};

/** The two media rows, blocked once we know the command cannot run. */
export function grokCliMediaRows(st: GrokCliStatus, probed: boolean): ModelCatalogRow[] {
  const block = !probed ? null
    : !st.installed
      ? { desktop: "blocked" as const, desktopWhy: "the grok command is not installed", desktopFix: "keys" as const }
      : !st.loggedIn
        ? { desktop: "blocked" as const, desktopWhy: "Grok CLI is not signed in — run grok login", desktopFix: "keys" as const }
        : null;
  const mark = (row: ModelCatalogRow): ModelCatalogRow => (
    block ? { ...row, capabilities: { ...row.capabilities, ...block } } : row
  );
  return [mark(CLI_IMAGE_ROW), mark(CLI_VIDEO_ROW)];
}

/** Append those rows when the option is on. A pure helper the picker and the tests share. */
export function withGrokCliRows(
  rows: ModelCatalogRow[], on: boolean, st: GrokCliStatus, probed: boolean,
): ModelCatalogRow[] {
  if (!on) return rows;
  return [...rows, ...grokCliMediaRows(st, probed)];
}

export function grokCliRow(id: string): ModelCatalogRow | null {
  if (id === GROK_CLI_IMAGE_ID) return CLI_IMAGE_ROW;
  if (id === GROK_CLI_VIDEO_ID) return CLI_VIDEO_ROW;
  return null;
}

export function grokCliSpec(id: string): { adapter: "grok-cli-image" | "grok-cli-video"; model: string } | null {
  if (id === GROK_CLI_IMAGE_ID) return { adapter: "grok-cli-image", model: "grok-imagine-image-2.0" };
  if (id === GROK_CLI_VIDEO_ID) return { adapter: "grok-cli-video", model: "grok-imagine-video-1.5" };
  return null;
}

export async function grokCliReady(): Promise<boolean> {
  const s = await refreshGrokCli();
  return s.installed && s.loggedIn;
}

export async function grokCliRun(opts: {
  kind: "chat" | "image" | "video";
  prompt: string;
  model: string;
  tools?: string;
  jsonSchema?: string;
  timeoutSecs: number;
  downloads: { url: string; name: string }[];
}): Promise<GrokRunResult> {
  // The key is the Rust argument's name (`req: GrokRunIn`). A flat payload
  // is rejected as "missing required key req" before grok is started.
  return await invokeStrict<GrokRunResult>("grok_cli_run", {
    req: {
      kind: opts.kind,
      prompt: opts.prompt,
      model: opts.model,
      tools: opts.tools ?? "",
      jsonSchema: opts.jsonSchema ?? "",
      timeoutSecs: opts.timeoutSecs,
      downloads: opts.downloads,
    },
  });
}

export async function grokCliTurn(req: ChatTurnReq, model: string): Promise<TurnMessage> {
  const run = await grokCliRun({
    kind: "chat",
    prompt: grokChatPrompt(req),
    model,
    tools: "",
    jsonSchema: req.tools?.length ? CHAT_SCHEMA : "",
    timeoutSecs: 180,
    downloads: [],
  });
  if (run.code !== 0 && !run.stdout.trim()) {
    throw new Error(run.stderr.trim() || `grok exited ${run.code}`);
  }
  const parsed = parseGrokResult(run.stdout);
  if (parsed.error) throw new Error(parsed.error);
  const calls = parsed.structured?.tool_calls ?? [];
  const content = (parsed.structured?.content ?? parsed.text ?? "").trim();
  return {
    content,
    tool_calls: calls.filter((c) => c.name).map((c) => ({
      function: { name: c.name, arguments: c.arguments ?? {} },
    })),
    ...(parsed.prompt || parsed.completion ? {
      usage: { prompt: parsed.prompt + parsed.cached, completion: parsed.completion, cached: parsed.cached },
    } : {}),
    ...(parsed.costUsd != null ? { costUsd: parsed.costUsd } : {}),
  };
}
