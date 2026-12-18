// A hosted image_gen on this machine.
//
// The bundled worker's hosted branch imports `providers`, which is the pod's
// adapter package and is not in this build — a GPT Image sheet died with
// `No module named 'providers'` and the rest of the chain was marked
// `dependency <id> failed`. The same call already exists here: `runByokJob`
// and the openai/gemini adapters. What that runner does not do is the landing
// `handle_image_gen` does after the picture exists (a bible slot, a beat, a
// scene still, a block's sheet), or the late-bound anchor lookup a body sheet
// needs because the face plate did not exist when the row was queued.
//
// Anchors are read through the JOB's plane, not `supabase`. The worker runs
// for whichever project queued the row, and the open-project client would
// look the face plate up in the wrong file.
import {
  finalizeSpec, panelPrompt, PROSE_FAMILIES, type Anchor, type Taken,
} from "./panelPrompt.ts";
import { SHEET_KINDS, sheetPrompt, type SheetSpec } from "./sheetPrompt.ts";
import { runByokJob, type ByokResult, type RunHooks } from "./byokRender.ts";
import { beatMetaAfter } from "./panelSpec.ts";
import type { JobIO } from "./jobIO.ts";
import type { Asset, Job } from "./db/types.ts";

/** `bible_assets.slot >= 90` is a withdrawal. Twin of `panelAnchors.ARCHIVE_SLOT`. */
const ARCHIVE_SLOT = 90;

type Payload = Record<string, unknown>;

export function anchorSpecs(payload: Payload): Anchor[] | null {
  if (Array.isArray(payload.anchors)) return payload.anchors as Anchor[];
  const eid = typeof payload.anchor_entry_id === "string" ? payload.anchor_entry_id : "";
  if (!eid) return null;
  const roles = Array.isArray(payload.anchor_roles)
    ? payload.anchor_roles.filter((r): r is string => typeof r === "string" && !!r)
    : [typeof payload.anchor_role === "string" && payload.anchor_role
        ? payload.anchor_role : "face"];
  return [{ entry_id: eid, roles }];
}

/** The prompt the provider is sent.
 *
 *  A `prompt_spec` is composed here for the prose families — that is the
 *  branch `handle_image_gen` runs once it knows the row is hosted. Anything
 *  this file cannot compose keeps the literal `prompt` the queue already
 *  wrote, which is the fallback that field exists for. */
export function hostedPrompt(
  payload: Payload, family: string, hasRefs: boolean, taken: Taken[],
): string {
  const fallback = typeof payload.prompt === "string" ? payload.prompt : "";
  const spec = payload.prompt_spec;
  if (!spec || typeof spec !== "object") return fallback;
  const kind = String((spec as { kind?: unknown }).kind ?? "");
  const prose = (PROSE_FAMILIES as readonly string[]).includes(family);
  if (!prose || (kind !== "panel" && !(SHEET_KINDS as readonly string[]).includes(kind))) {
    if (fallback) return fallback;
    throw new Error(
      kind
        ? `this build cannot compose a ${kind} prompt for ${family || "this model"}`
        : "this image job has no prompt");
  }
  const fin = finalizeSpec(spec as SheetSpec, anchorSpecs(payload), taken, hasRefs);
  return kind === "panel" ? panelPrompt(fin, family) : sheetPrompt(fin, family);
}

function explicitRefs(payload: Payload): string[] {
  return Array.isArray(payload.ref_asset_ids)
    ? payload.ref_asset_ids.filter((x): x is string => typeof x === "string" && !!x)
    : [];
}

function proseFamily(payload: Payload): string {
  const named = Array.isArray(payload.byok_providers) ? payload.byok_providers : [];
  for (const p of named) {
    if (p === "openai" || p === "google" || p === "xai") return p;
    // The CLI row is not an xAI key. The sheet is still the same sentences.
    if (p === "grok-cli") return "xai";
  }
  return "";
}

async function oneSheet(io: JobIO, entryId: string, role?: string) {
  let q = io.from("bible_assets").select("asset_id,role")
    .eq("entry_id", entryId).lt("slot", ARCHIVE_SLOT)
    .order("slot").limit(1);
  if (role) q = q.eq("role", role);
  else q = q.neq("role", "coverage");
  const { data } = await q;
  return ((data ?? [])[0] ?? null) as { asset_id: string; role: string | null } | null;
}

/** Late-bound anchors → asset ids, through this job's own plane.
 *
 *  The same preference order as `resolveAnchors`: each listed role, then any
 *  live plate except a coverage grid, then the parent of a variant that has
 *  no sheet of its own yet. */
export async function resolveHostedAnchors(
  io: JobIO, anchors: Anchor[] | null,
): Promise<{ refIds: string[]; taken: Taken[] }> {
  const refIds: string[] = [];
  const taken: Taken[] = [];
  const add = (entry_id: string, role: string | null, assetId: string) => {
    if (!refIds.includes(assetId)) {
      refIds.push(assetId);
      taken.push({ entry_id, role });
    }
  };
  for (const a of anchors ?? []) {
    const eid = a?.entry_id;
    if (!eid) continue;
    let found = false;
    const one = !!a.first;
    for (const role of a.roles?.length ? a.roles : ["face"]) {
      const row = await oneSheet(io, eid, role);
      if (row) {
        found = true;
        add(eid, role, row.asset_id);
        if (one) break;
      }
    }
    if (!found) {
      const row = await oneSheet(io, eid);
      if (row) {
        found = true;
        add(eid, row.role ?? null, row.asset_id);
      }
    }
    if (!found) {
      const { data } = await io.from("bible_entries").select("doc").eq("id", eid).limit(1);
      const parent = ((data ?? [])[0] as { doc?: { variant_of?: string } } | undefined)
        ?.doc?.variant_of;
      if (parent) {
        for (const role of ["turnaround", "full_body", "outfit", "face"]) {
          const row = await oneSheet(io, parent, role);
          if (row) {
            add(eid, role, row.asset_id);
            break;
          }
        }
      }
    }
  }
  return { refIds, taken };
}

async function land(io: JobIO, payload: Payload, asset: Asset | undefined) {
  if (!payload.auto_accept || !asset) return;
  const target = (payload.target ?? {}) as {
    bible_entry_id?: string; role?: string; slot?: number;
    scene_id?: string; beat_id?: string; as?: string; block_id?: string;
  };
  if (target.bible_entry_id) {
    await io.from("bible_assets").upsert({
      entry_id: target.bible_entry_id,
      asset_id: asset.id,
      role: target.role || "master",
      slot: Number(target.slot ?? 0),
    }, { onConflict: "entry_id,asset_id" });
  }
  if (target.scene_id) {
    await io.from("scenes").update({ still_asset_id: asset.id }).eq("id", target.scene_id);
  }
  if (target.beat_id) {
    const { data } = await io.from("beats").select("id,meta").eq("id", target.beat_id).limit(1);
    const row = ((data ?? [])[0] ?? null) as { meta?: Record<string, unknown> } | null;
    if (row) {
      await io.from("beats").update({
        meta: beatMetaAfter(row.meta ?? {}, asset.id, target.as),
      }).eq("id", target.beat_id);
    }
  }
  if (target.block_id) {
    const { data } = await io.from("generation_blocks")
      .select("id,params,status").eq("id", target.block_id).limit(1);
    const block = ((data ?? [])[0] ?? null) as {
      params?: Record<string, unknown>; status?: string;
    } | null;
    if (block) {
      await io.from("generation_blocks").update({
        params: { ...(block.params ?? {}), sheet_asset_id: asset.id },
        ...(block.status === "generated" ? { status: "stale" } : {}),
      }).eq("id", target.block_id);
    }
  }
}

/** Run one hosted `image_gen` and land it where the payload aimed it. */
export async function runHostedImageJob(
  job: Job, hooks: RunHooks = {}, io?: JobIO,
  deps: { run?: typeof runByokJob } = {},
): Promise<ByokResult> {
  const plane = io ?? (await import("./jobIO.ts")).OPEN_PROJECT_IO;
  const payload = (job.payload ?? {}) as Payload;
  const modelId = String(job.model_id || payload.model_id || payload.model_key || "").trim();
  if (!modelId) throw new Error("this image job names no model");

  const explicit = explicitRefs(payload);
  const resolved = explicit.length
    ? { refIds: explicit, taken: [] as Taken[] }
    : await resolveHostedAnchors(plane, anchorSpecs(payload));
  const family = proseFamily(payload);
  const spec = payload.prompt_spec;
  const kind = spec && typeof spec === "object"
    ? String((spec as { kind?: unknown }).kind ?? "") : "";
  const prompt = hostedPrompt(payload, family, resolved.refIds.length > 0, resolved.taken);
  const quality = typeof payload.quality === "string" && payload.quality
    ? payload.quality
    : (kind === "panel" ? "low" : "medium");

  const shaped: Job = {
    ...job,
    model_id: modelId,
    payload: {
      ...payload,
      model_id: modelId,
      prompt,
      quality,
      ref_asset_ids: resolved.refIds,
    },
  };
  const run = deps.run ?? runByokJob;
  const res = await run(shaped, hooks, plane);
  await land(plane, payload, res.assets[0]);
  return res;
}
