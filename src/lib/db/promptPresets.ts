// Named prompts, with image and video samples, kept in the studio library.
//
// A preset is a template applied by value. Saving one copies the sample into
// studio storage, so deleting the project it came from does not delete the
// sample. Tags are whatever the user typed — there is no starter list.
import { projectStores } from "../projectAccess.ts";
import { uuid, type Row } from "../localStore.ts";
import {
  mediaPort, stampStudioMeta, studioFind, studioInsert, studioRemove, studioRows, studioUpdate,
} from "../studioLibrary.ts";
import type { Asset, PromptPreset } from "./types";

export type { PromptPreset };

export interface PresetSample {
  preset_id: string;
  asset: Asset;
  role: "cover" | "sample";
  origin: "generated" | "uploaded" | "library";
  caption: string | null;
  idx: number;
}

function asPreset(row: Row): PromptPreset {
  return {
    id: String(row.id),
    project_id: (row.project_id ?? null) as string | null,
    name: String(row.name ?? ""),
    prompt: String(row.prompt ?? ""),
    negative: (row.negative ?? null) as string | null,
    kind: row.kind === "image" ? "image" : "video",
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    recipe: (row.recipe ?? {}) as PromptPreset["recipe"],
    source_asset_id: (row.source_asset_id ?? null) as string | null,
    source_job_id: (row.source_job_id ?? null) as string | null,
    source: (row.source ?? "manual") as PromptPreset["source"],
    notes: (row.notes ?? null) as string | null,
    created_at: String(row.created_at ?? ""),
    updated_at: String(row.updated_at ?? ""),
  };
}

function asAsset(row: Row): Asset {
  return row as Asset;
}

export function normalizeTags(tags: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const t = raw.trim().replace(/,$/, "");
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export async function loadPromptPresets(opts: {
  projectId?: string | null;
  kind?: "image" | "video";
  tag?: string;
  search?: string;
} = {}): Promise<PromptPreset[]> {
  let rows = studioRows("prompt_presets").map(asPreset);
  if (opts.projectId) {
    rows = rows.filter((p) => p.project_id == null || p.project_id === opts.projectId);
  }
  if (opts.kind) rows = rows.filter((p) => p.kind === opts.kind);
  if (opts.tag) {
    const want = opts.tag.toLowerCase();
    rows = rows.filter((p) => p.tags.some((t) => t.toLowerCase() === want));
  }
  if (opts.search) {
    const q = opts.search.toLowerCase();
    rows = rows.filter((p) =>
      p.name.toLowerCase().includes(q) || p.prompt.toLowerCase().includes(q)
      || p.tags.some((t) => t.toLowerCase().includes(q)));
  }
  return rows.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
}

export async function getPromptPreset(id: string): Promise<PromptPreset | null> {
  const row = studioFind("prompt_presets", id);
  return row ? asPreset(row) : null;
}

export async function listPresetTags(): Promise<string[]> {
  const seen = new Map<string, string>();
  for (const p of studioRows("prompt_presets")) {
    for (const t of (Array.isArray(p.tags) ? p.tags : []) as string[]) {
      const key = t.toLowerCase();
      if (!seen.has(key)) seen.set(key, t);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export async function savePromptPreset(
  input: Partial<PromptPreset> & { name: string; prompt: string },
  sampleAssetIds?: string[],
): Promise<PromptPreset> {
  const now = new Date().toISOString();
  const id = input.id ?? uuid();
  const existing = studioFind("prompt_presets", id);
  const row: Row = {
    ...(existing ?? {}),
    id,
    project_id: input.project_id === undefined ? (existing?.project_id ?? null) : input.project_id,
    name: input.name,
    prompt: input.prompt,
    negative: input.negative === undefined ? (existing?.negative ?? null) : input.negative,
    kind: input.kind ?? existing?.kind ?? "video",
    tags: normalizeTags(input.tags ?? (existing?.tags as string[] | undefined) ?? []),
    recipe: input.recipe ?? existing?.recipe ?? {},
    source_asset_id: input.source_asset_id === undefined ? (existing?.source_asset_id ?? null) : input.source_asset_id,
    source_job_id: input.source_job_id === undefined ? (existing?.source_job_id ?? null) : input.source_job_id,
    source: input.source ?? existing?.source ?? "manual",
    notes: input.notes === undefined ? (existing?.notes ?? null) : input.notes,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
  if (existing) studioUpdate("prompt_presets", [existing], row);
  else studioInsert("prompt_presets", [row]);
  if (sampleAssetIds?.length) {
    for (let i = 0; i < sampleAssetIds.length; i++) {
      await addPresetSampleFromAsset(id, sampleAssetIds[i], { cover: i === 0 });
    }
  }
  return asPreset(studioFind("prompt_presets", id) ?? row);
}

export async function updatePromptPreset(id: string, patch: Partial<PromptPreset>): Promise<void> {
  const existing = studioFind("prompt_presets", id);
  if (!existing) throw new Error(`no preset ${id}`);
  const next = { ...patch } as Row;
  if (patch.tags) next.tags = normalizeTags(patch.tags);
  studioUpdate("prompt_presets", [existing], next);
}

export async function deletePromptPreset(id: string): Promise<void> {
  const existing = studioFind("prompt_presets", id);
  if (!existing) return;
  const samples = studioRows("prompt_preset_samples").filter((s) => s.preset_id === id);
  studioRemove("prompt_presets", [existing]);
  if (samples.length) studioRemove("prompt_preset_samples", samples);
  const keys: string[] = [];
  for (const s of samples) {
    const still = studioRows("prompt_preset_samples").some((x) => x.asset_id === s.asset_id)
      || studioRows("library_bible_assets").some((x) => x.asset_id === s.asset_id)
      || studioRows("library_bible_entries").some((x) => x.voice_ref_asset_id === s.asset_id);
    if (still) continue;
    const asset = studioFind("studio_assets", String(s.asset_id));
    if (!asset) continue;
    if (asset.b2_key) keys.push(String(asset.b2_key));
    studioRemove("studio_assets", [asset]);
  }
  if (keys.length) await mediaPort().remove("_studio", keys);
}

export async function loadPresetSamples(presetIds: string[]): Promise<Map<string, PresetSample[]>> {
  const want = new Set(presetIds);
  const out = new Map<string, PresetSample[]>();
  for (const id of presetIds) out.set(id, []);
  const links = studioRows("prompt_preset_samples").filter((s) => want.has(String(s.preset_id)));
  for (const s of links) {
    const asset = studioFind("studio_assets", String(s.asset_id));
    if (!asset) continue;
    const list = out.get(String(s.preset_id))!;
    list.push({
      preset_id: String(s.preset_id),
      asset: asAsset(asset),
      role: s.role === "cover" ? "cover" : "sample",
      origin: (s.origin ?? "uploaded") as PresetSample["origin"],
      caption: (s.caption ?? null) as string | null,
      idx: Number(s.idx ?? 0),
    });
  }
  for (const list of out.values()) list.sort((a, b) => a.idx - b.idx);
  return out;
}

function locateAsset(assetId: string): { asset: Asset; owner: string } | null {
  const studio = studioFind("studio_assets", assetId);
  if (studio) return { asset: asAsset(studio), owner: "_studio" };
  for (const store of projectStores()) {
    const row = store.find("assets", assetId);
    if (row) return { asset: asAsset(row), owner: store.projectId };
  }
  return null;
}

function sampleKind(kind: string): "image" | "video" | null {
  if (kind === "image" || kind === "frame") return "image";
  if (kind === "video" || kind === "render") return "video";
  return null;
}

export async function addPresetSampleFromAsset(
  presetId: string,
  assetId: string,
  opts: { cover?: boolean; caption?: string; origin?: PresetSample["origin"] } = {},
): Promise<PresetSample> {
  if (!studioFind("prompt_presets", presetId)) throw new Error(`no preset ${presetId}`);
  const found = locateAsset(assetId);
  if (!found) throw new Error("that sample is not on this machine");
  const sk = sampleKind(found.asset.kind);
  if (!sk) throw new Error("only image and video files can be samples");
  let asset = found.asset;
  if (found.owner !== "_studio") {
    asset = await copyIntoStudio(found.asset, found.owner, opts.origin === "generated" ? "generated" : "library");
  }
  return linkSample(presetId, asset, {
    cover: opts.cover,
    caption: opts.caption,
    origin: opts.origin ?? (found.owner === "_studio" ? "library" : "library"),
  });
}

export async function addPresetSampleFromFile(
  presetId: string,
  file: File,
  opts: { cover?: boolean; caption?: string } = {},
): Promise<PresetSample> {
  if (!studioFind("prompt_presets", presetId)) throw new Error(`no preset ${presetId}`);
  const kind = fileKind(file);
  if (!kind) throw new Error("only image and video files can be samples");
  const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] ?? (kind === "video" ? "mp4" : "png")).toLowerCase();
  const id = uuid();
  const key = `${kind === "video" ? "videos" : "images"}/${id}.${ext}`;
  const bytes = new Uint8Array(await file.arrayBuffer());
  await mediaPort().writeBytes("_studio", key, bytes);
  const [row] = studioInsert("studio_assets", [{
    id,
    kind,
    b2_key: key,
    content_type: file.type || (kind === "video" ? "video/mp4" : "image/png"),
    bytes: file.size,
    origin: "uploaded",
    tags: [],
    meta: stampStudioMeta({ original_name: file.name }, key),
  }]);
  return linkSample(presetId, asAsset(row), { cover: opts.cover, caption: opts.caption, origin: "uploaded" });
}

export function fileKind(file: { type?: string; name?: string }): "image" | "video" | null {
  const type = file.type ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  const name = (file.name ?? "").toLowerCase();
  if (/\.(png|jpe?g|webp|gif)$/.test(name)) return "image";
  if (/\.(mp4|webm|mov|mkv|m4v)$/.test(name)) return "video";
  return null;
}

async function copyIntoStudio(asset: Asset, from: string, _why: string): Promise<Asset> {
  const ext = asset.b2_key.split(".").pop() || "bin";
  const kind = sampleKind(asset.kind) ?? "image";
  const id = uuid();
  const key = `${kind === "video" ? "videos" : "images"}/${id}.${ext}`;
  await mediaPort().copy(from, "_studio", asset.b2_key, key);
  const [row] = studioInsert("studio_assets", [{
    ...asset,
    id,
    project_id: null,
    kind,
    b2_key: key,
    origin: "derived",
    source_job_id: null,
    meta: stampStudioMeta({ ...(asset.meta ?? {}), copied_from: asset.id }, key),
  }]);
  return asAsset(row);
}

function linkSample(
  presetId: string,
  asset: Asset,
  opts: { cover?: boolean; caption?: string; origin: PresetSample["origin"] },
): PresetSample {
  const existing = studioRows("prompt_preset_samples").filter((s) => s.preset_id === presetId);
  const already = existing.find((s) => s.asset_id === asset.id);
  const cover = opts.cover ?? existing.length === 0;
  const row: Row = {
    preset_id: presetId,
    asset_id: asset.id,
    role: cover ? "cover" : "sample",
    origin: opts.origin,
    caption: opts.caption ?? null,
    idx: already ? already.idx : existing.length,
  };
  if (already) studioUpdate("prompt_preset_samples", [already], row);
  else studioInsert("prompt_preset_samples", [row]);
  return {
    preset_id: presetId,
    asset,
    role: cover ? "cover" : "sample",
    origin: opts.origin,
    caption: opts.caption ?? null,
    idx: Number(row.idx),
  };
}

export async function removePresetSample(presetId: string, assetId: string): Promise<void> {
  const row = studioRows("prompt_preset_samples").find((s) => s.preset_id === presetId && s.asset_id === assetId);
  if (!row) return;
  const wasCover = row.role === "cover";
  studioRemove("prompt_preset_samples", [row]);
  if (wasCover) {
    const rest = studioRows("prompt_preset_samples").filter((s) => s.preset_id === presetId);
    if (rest[0]) studioUpdate("prompt_preset_samples", [rest[0]], { role: "cover" });
  }
}

export async function setPresetCover(presetId: string, assetId: string): Promise<void> {
  const row = studioRows("prompt_preset_samples").find((s) => s.preset_id === presetId && s.asset_id === assetId);
  if (!row) throw new Error("that sample is not on this preset");
  studioUpdate("prompt_preset_samples", [row], { role: "cover" });
}
