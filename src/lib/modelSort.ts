// Group model picker rows by maker/family and sort each family newest-first.
//
// Pure TypeScript with zero browser or asset imports so `node --test` checks it
// directly alongside `brands.test.ts`. Both `TieredModelMenu` and
// `AudioVoiceStudio` (plus `BackendMenu` for Director LLMs) share this sorting.

export interface SortableModel {
  id: string;
  family?: string | null;
  display_name: string;
  provider?: string | null;
  sort?: number;
  enabled?: boolean;
  modes?: string[];
}

export interface SortableBackend {
  id: string;
  tier?: "cloud" | "byok" | "local";
  model: string;
  label?: string;
}

const GROUP_PREFIXES: [string, string][] = [
  ["minimax-h3", "minimax-h3"],
  ["h3", "minimax-h3"],
  ["minimax-music", "minimax-music"],
  ["music", "minimax-music"],
  ["elevenlabs", "elevenlabs"],
  ["fish", "fish"],
  ["breeze", "breeze"],
  ["qwen3-tts", "qwen-tts"],
  ["qwen-tts", "qwen-tts"],
  ["openai-tts", "openai-tts"],
  ["voxtral", "voxtral"],
  ["seedance", "seedance"],
  ["seedream", "seedream"],
  ["seedvr", "seedvr"],
  ["wan", "wan"],
  ["ltx", "ltx"],
  ["kling", "kling"],
  ["gemini-omni", "gemini-omni"],
  ["gemini", "gemini"],
  ["openai", "openai"],
  ["gpt", "openai"],
  ["qwen", "qwen"],
  ["acestep", "acestep"],
  ["ace-step", "acestep"],
  ["suno", "suno"],
  ["yue", "yue2"],
  ["stable-audio", "stable-audio"],
  ["mmaudio", "mmaudio"],
  ["flux", "flux"],
  ["sensenova", "sensenova"],
  ["anima", "anima"],
];

/** Canonical family bucket so closely related versions sit together. */
export function familyGroupKey(m: {
  family?: string | null;
  display_name?: string;
  id?: string;
  provider?: string | null;
}): string {
  const fam = (m.family ?? "").toLowerCase().trim();
  const id = (m.id ?? "").toLowerCase().trim();
  const hit = GROUP_PREFIXES.find(([k]) => fam.startsWith(k) || (!fam && id.startsWith(k)));
  if (hit) return hit[1];
  const base = fam || id || (m.display_name ?? "").toLowerCase();
  return base.replace(/[-.\s]v?\d+(?:\.\d+)?$/, "");
}

/** Extract a comparable version tuple from a display name, skipping params/res. */
export function parseVersionTuple(text: string): number[] {
  const scrubbed = text
    .replace(/\bset\s+of\s+\d+\b/gi, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:gb|mb|[bkmpx])\b/gi, " ")
    .replace(/\b\d+\s*-?\s*steps?\b/gi, " ")
    // Standalone 4-digit year/date suffixes such as `2511` are not version tags.
    .replace(/\b\d{4}\b/g, " ");

  const parts: number[] = [];
  const re = /(?:(?<![a-z0-9])(?:v|s)?|\b(?:yue|qwen|h|seedvr))(\d{1,2}(?:\.\d{1,2})?)\b/gi;
  for (const m of scrubbed.matchAll(re)) {
    const nums = m[1].split(".").map((s) => Number(s));
    if (nums.every((n) => Number.isFinite(n))) {
      parts.push(...nums);
    }
  }
  return parts;
}

/** Within equal versions, flagship/pro variants sort ahead of lite/flash tiers. */
function variantWeight(text: string): number {
  const s = text.toLowerCase();
  if (/\bfable\b|\bastra\b|\bcarbon\b/.test(s)) return 5;
  if (/\bopus\b|\bpro\b/.test(s)) return 4;
  if (/\bpdd\b|\bxl\b/.test(s) && !/\bsft\b/.test(s)) return 3;
  if (/\bhydrogen\b|\bsonnet\b|\bsol\b|\bprime\b|\bmedium\b/.test(s)) return 2;
  if (/\bterra\b|\bsft\b|\bturbo\b/.test(s)) return 1;
  if (/\bhaiku\b|\bluna\b/.test(s)) return 0;
  if (/\bflash-lite\b|\blite\b|\bmini\b|\bsmall\b|\bset of 4\b/.test(s)) return -2;
  if (/\bflash\b/.test(s)) return -1;
  return 3;
}

/** Compare model labels so newer versions sort first. */
export function compareVersionDesc(a: string, b: string): number {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const na = va[i] ?? 0;
    const nb = vb[i] ?? 0;
    if (na !== nb) return nb - na;
  }
  const wa = variantWeight(a);
  const wb = variantWeight(b);
  if (wa !== wb) return wb - wa;
  return 0;
}

/** Group models of the same family together and sort newest versions first. */
export function groupAndSortModels<T extends SortableModel>(
  rows: readonly T[],
  opts: { mode?: string } = {},
): T[] {
  const isTts =
    opts.mode === "tts" || (rows.length > 0 && rows.every((r) => r.modes?.includes("tts")));

  const buckets = new Map<string, T[]>();
  for (const r of rows) {
    const k = familyGroupKey(r);
    const list = buckets.get(k);
    if (list) list.push(r);
    else buckets.set(k, [r]);
  }

  const cmpRow = (a: T, b: T) =>
    Number(b.enabled ?? true) - Number(a.enabled ?? true) ||
    compareVersionDesc(a.display_name || a.id, b.display_name || b.id) ||
    (a.sort ?? 999) - (b.sort ?? 999) ||
    a.display_name.localeCompare(b.display_name);

  for (const list of buckets.values()) list.sort(cmpRow);

  const groups = [...buckets.entries()].map(([key, items]) => ({
    key,
    items,
    anyEnabled: items.some((i) => i.enabled !== false),
    minSort: Math.min(...items.map((i) => i.sort ?? 999)),
  }));

  groups.sort((ga, gb) => {
    if (isTts) {
      const aEl = ga.key === "elevenlabs" && ga.anyEnabled ? 0 : 1;
      const bEl = gb.key === "elevenlabs" && gb.anyEnabled ? 0 : 1;
      if (aEl !== bEl) return aEl - bEl;
    }
    if (ga.anyEnabled !== gb.anyEnabled) return Number(gb.anyEnabled) - Number(ga.anyEnabled);
    return ga.minSort - gb.minSort || ga.key.localeCompare(gb.key);
  });

  return groups.flatMap((g) => g.items);
}

/** Prefer ElevenLabs (v4 first, then v3) as the default TTS engine over OpenAI. */
export function defaultTtsModel<T extends { id: string; family?: string | null; enabled?: boolean }>(
  models: readonly T[],
): T | null {
  const active = models.filter((m) => m.enabled !== false);
  const pool = active.length ? active : models;
  return (
    pool.find((m) => m.id === "elevenlabs-v4") ??
    pool.find((m) => m.id === "elevenlabs-v3") ??
    pool.find((m) => (m.family ?? "").toLowerCase() === "elevenlabs") ??
    pool[0] ??
    null
  );
}

export type BackendProviderKey = "google" | "openai" | "anthropic" | "xai" | "ollama" | "other";

const PROVIDER_META: Record<BackendProviderKey, { label: string; order: number }> = {
  google: { label: "Google Gemini", order: 0 },
  openai: { label: "OpenAI GPT", order: 1 },
  anthropic: { label: "Anthropic Claude", order: 2 },
  xai: { label: "xAI Grok", order: 3 },
  ollama: { label: "Local", order: 4 },
  other: { label: "Other", order: 5 },
};

/** Resolve a canonical provider key for grouping Director LLM backends. */
export function backendProviderKey(id: string): BackendProviderKey {
  const s = id.toLowerCase();
  if (s.includes("gemini") || s.includes("google")) return "google";
  if (s.includes("gpt") || s.includes("openai")) return "openai";
  if (s.includes("claude") || s.includes("anthropic")) return "anthropic";
  if (s.includes("grok") || s.includes("xai")) return "xai";
  if (s.includes("ollama")) return "ollama";
  return "other";
}

/** Group Director backends under provider headers, sorted newest version first. */
export function groupBackendsByProvider<T extends SortableBackend>(
  items: readonly T[],
): { provider: BackendProviderKey; label: string; rows: T[] }[] {
  const byProv = new Map<BackendProviderKey, T[]>();
  for (const item of items) {
    const p = backendProviderKey(item.id);
    const list = byProv.get(p);
    if (list) list.push(item);
    else byProv.set(p, [item]);
  }
  return [...byProv.entries()]
    .sort(([a], [b]) => PROVIDER_META[a].order - PROVIDER_META[b].order)
    .map(([provider, list]) => ({
      provider,
      label: PROVIDER_META[provider].label,
      rows: [...list].sort(
        (a, b) =>
          compareVersionDesc(a.model, b.model) || a.model.localeCompare(b.model),
      ),
    }));
}
