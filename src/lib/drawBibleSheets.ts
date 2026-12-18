// Shared reference-sheet job queue helpers used by the Cast & world tab
// ("Draw all" / "Redraw all").
//
// Characters always anchor their body/turnaround sheet on their face plate,
// props resolve late-bound character/location anchors and printed text, and
// characters/locations follow up with an H3 coverage take.
import { enqueueJob, type EnqueueJob } from "./db/jobs";
import { modelKeyOf } from "./projectSettings";
import type { BibleEntry, Job } from "./db/types";

/** True when an image_gen or orbit_sheet job is already queued or running for
 *  `entryId`. The two job kinds name the entry differently (`target.bible_entry_id`
 *  vs `entry_id`), so both are checked. */
export function sheetJobInFlight(
  jobs: readonly Pick<Job, "payload">[],
  entryId: string,
): boolean {
  return jobs.some((j) => {
    const p = (j.payload ?? {}) as Record<string, unknown>;
    return (p.target as { bible_entry_id?: string } | undefined)?.bible_entry_id === entryId
      || p.entry_id === entryId;
  });
}

export interface SheetQueueContext {
  projectId: string;
  allEntries: readonly BibleEntry[];
  imageModel: string;
  imageQuality?: string | null;
  projStyle?: string;
  worldBible?: Record<string, unknown>;
}

function buildEntryJobs(
  entry: BibleEntry,
  ctx: SheetQueueContext,
): EnqueueJob[] {
  if (entry.kind === "lore") return [];
  const out: EnqueueJob[] = [];

  if (entry.kind === "character") {
    const faceId = crypto.randomUUID();
    const bodyId = crypto.randomUUID();

    out.push({
      id: faceId,
      kind: "image_gen",
      lane: "gpu",
      priority: 20,
      project_id: ctx.projectId,
      payload: {
        prompt_spec: {
          kind: "character",
          role: "face",
          name: entry.name,
          identity: entry.identity_line ?? entry.summary,
          style: ctx.projStyle,
          ...(ctx.worldBible ? { world: ctx.worldBible } : {}),
        },
        prompt: `character reference, face portrait: ${entry.identity_line ?? entry.name}`,
        width: 1024,
        height: 1024,
        model_key: modelKeyOf(ctx.imageModel),
        ...(ctx.imageQuality ? { quality: ctx.imageQuality } : {}),
        seed: Math.floor(Math.random() * 1e9),
        target: { bible_entry_id: entry.id, role: "face", slot: 0 },
        auto_accept: true,
      },
    });

    out.push({
      id: bodyId,
      kind: "image_gen",
      lane: "gpu",
      priority: 20,
      project_id: ctx.projectId,
      depends_on: [faceId],
      payload: {
        anchor_entry_id: entry.id,
        anchor_roles: ["face"],
        prompt_spec: {
          kind: "character",
          role: "full_body",
          name: entry.name,
          identity: entry.identity_line ?? entry.summary,
          style: ctx.projStyle,
          ...(ctx.worldBible ? { world: ctx.worldBible } : {}),
        },
        prompt: `character reference, full body: ${entry.identity_line ?? entry.name}`,
        width: 1024,
        height: 1024,
        model_key: modelKeyOf(ctx.imageModel),
        ...(ctx.imageQuality ? { quality: ctx.imageQuality } : {}),
        seed: Math.floor(Math.random() * 1e9),
        target: { bible_entry_id: entry.id, role: "full_body", slot: 1 },
        auto_accept: true,
      },
    });

    out.push({
      id: crypto.randomUUID(),
      kind: "orbit_sheet",
      lane: "gpu",
      priority: 20,
      project_id: ctx.projectId,
      depends_on: [faceId, bodyId],
      payload: {
        entry_id: entry.id,
        sheet_mode: "coverage",
        label: `${entry.name.split(" — ")[0].slice(0, 44)} · turnaround sheet`,
      },
    });
    return out;
  }

  if (entry.kind === "environment") {
    const masterId = crypto.randomUUID();
    out.push({
      id: masterId,
      kind: "image_gen",
      lane: "gpu",
      priority: 20,
      project_id: ctx.projectId,
      payload: {
        prompt_spec: {
          kind: "environment",
          role: "master",
          name: entry.name,
          identity: entry.identity_line ?? entry.summary,
          style: ctx.projStyle,
          ...(ctx.worldBible ? { world: ctx.worldBible } : {}),
        },
        prompt: `environment reference: ${entry.identity_line ?? entry.summary ?? entry.name}`,
        width: 1280,
        height: 720,
        model_key: modelKeyOf(ctx.imageModel),
        ...(ctx.imageQuality ? { quality: ctx.imageQuality } : {}),
        seed: Math.floor(Math.random() * 1e9),
        target: { bible_entry_id: entry.id, role: "master", slot: 0 },
        auto_accept: true,
      },
    });

    out.push({
      id: crypto.randomUUID(),
      kind: "orbit_sheet",
      lane: "gpu",
      priority: 20,
      project_id: ctx.projectId,
      depends_on: [masterId],
      payload: {
        entry_id: entry.id,
        sheet_mode: "coverage",
        label: `${entry.name.split(" — ")[0].slice(0, 44)} · coverage sheet`,
      },
    });
    return out;
  }

  // Prop: single product shot with late-bound character/location anchors if referenced.
  const doc = (entry.doc ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof doc[k] === "string" ? (doc[k] as string).trim() : "");
  const reads = str("reads"), depicts = str("depicts"), fixedTo = str("fixed_to");
  const text = [entry.identity_line, entry.summary, reads, depicts].filter(Boolean).join(" ");
  const byName = (kind: string, name: string) =>
    ctx.allEntries.find((b) => b.kind === kind && b.name.toLowerCase() === name.toLowerCase());

  const anchors: { entry_id: string; roles: string[] }[] = [];
  const who = depicts ? byName("character", depicts) : [...ctx.allEntries]
    .filter((b) => b.kind === "character")
    .sort((a, b) => b.name.length - a.name.length)
    .find((b) => new RegExp(`\\b${b.name.split(" — ")[0]
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
  if (who) anchors.push({ entry_id: who.id, roles: ["face", "full_body"] });
  const where = fixedTo ? byName("environment", fixedTo) : undefined;
  if (where) anchors.push({ entry_id: where.id, roles: ["master"] });

  out.push({
    id: crypto.randomUUID(),
    kind: "image_gen",
    lane: "gpu",
    priority: 20,
    project_id: ctx.projectId,
    payload: {
      prompt_spec: {
        kind: "prop",
        role: "ref",
        name: entry.name,
        identity: entry.identity_line ?? entry.summary,
        style: ctx.projStyle,
        ...(ctx.worldBible ? { world: ctx.worldBible } : {}),
        ...(reads ? { reads } : {}),
        ...(depicts ? { depicts } : {}),
        ...(where ? { sited: true } : {}),
      },
      prompt: `prop reference: ${entry.identity_line ?? entry.summary ?? entry.name}`,
      width: 1024,
      height: 1024,
      model_key: modelKeyOf(ctx.imageModel),
      ...(ctx.imageQuality ? { quality: ctx.imageQuality } : {}),
      seed: Math.floor(Math.random() * 1e9),
      ...(anchors.length ? { anchors } : {}),
      target: { bible_entry_id: entry.id, role: "ref", slot: 0 },
      auto_accept: true,
    },
  });
  return out;
}

/** Build and enqueue reference sheets for a list of cast/world entries. */
export async function enqueueBibleSheetBatch(
  entries: readonly BibleEntry[],
  ctx: SheetQueueContext,
  opts?: { beforeEnqueue?: () => Promise<void> },
): Promise<{ queued: number; warnings: string[] }> {
  const built = entries.flatMap((e) => buildEntryJobs(e, ctx));
  if (!built.length) return { queued: 0, warnings: [] };

  await opts?.beforeEnqueue?.();

  const warnings: string[] = [];
  let queued = 0;
  // Sequentially, so dependencies land before their dependents.
  for (const job of built) {
    try {
      await enqueueJob(job);
      queued++;
    } catch (e) {
      if (job.kind === "orbit_sheet") {
        warnings.push(String((e as Error).message || e).slice(0, 140));
      } else {
        throw e;
      }
    }
  }
  return { queued, warnings };
}
