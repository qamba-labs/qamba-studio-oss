// What the Civitai hub's search can be narrowed by — sort, period, and the
// model an adapter or a workflow was made for — and the pure rules behind the
// controls, so they can be tested without a screen.
//
// THE BASE-MODEL FILTER IS BY FAMILY, NOT BY TAG. Civitai tags one model many
// ways (SDXL alone is nine tags this app files under one family: Pony,
// Illustrious, NoobAI…) and the question the user is asking is "what runs on
// the model I have", which is the family. A chip selects a family and sends
// every tag `HUB_BASE_TAGS` files under it; several chips OR together (the
// API's `baseModels` is an OR — measured). The tags are sent verbatim because
// the filter is case-sensitive; see the table's own note.
//
// Families installed on THIS machine come first and are marked, so the likely
// choice is the nearest one — but nothing is preselected: a filter the user
// did not set is a search that silently hides what they typed for.

import { FAMILIES, variantInstalled } from "./engineCatalog.ts";
import { HUB_BASE_TAGS } from "./localLoras.ts";

export const HUB_SORTS = ["Most Downloaded", "Highest Rated", "Newest"] as const;
export type HubSort = (typeof HUB_SORTS)[number];

export const HUB_PERIODS = [
  { id: "AllTime", label: "all time" },
  { id: "Year", label: "this year" },
  { id: "Month", label: "this month" },
  { id: "Week", label: "this week" },
  { id: "Day", label: "today" },
] as const;
export type HubPeriod = (typeof HUB_PERIODS)[number]["id"];

export interface HubFilters { sort: HubSort; period: HubPeriod; families: string[] }
export const DEFAULT_HUB_FILTERS: HubFilters = { sort: "Most Downloaded", period: "AllTime", families: [] };

export interface BaseChip {
  familyId: string;
  name: string;
  tags: readonly string[];
  /** a variant of this family is on this machine */
  installed: boolean;
}

/** One chip per family the hub can file a download under — installed first,
 *  then catalogue order. `have` is `engine_status.files`; null (web, or no
 *  answer yet) marks nothing installed rather than guessing. */
export function baseChips(have: Set<string> | null): BaseChip[] {
  const chips: BaseChip[] = [];
  for (const fam of FAMILIES) {
    const tags = HUB_BASE_TAGS[fam.id];
    if (!tags?.length) continue;
    const installed = !!have && fam.variants.some((v) => variantInstalled(fam, v, have));
    chips.push({ familyId: fam.id, name: fam.name, tags, installed });
  }
  return [...chips.filter((c) => c.installed), ...chips.filter((c) => !c.installed)];
}

/** The `baseModels` a family selection sends, deduplicated, in table order. */
export function baseModelsFor(families: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of families) for (const t of HUB_BASE_TAGS[f] ?? []) if (!out.includes(t)) out.push(t);
  return out;
}

/** The search options the filters mean. PERIOD is a window over the ranking
 *  metric (downloads or rating within it); "Newest" ranks by date, so the
 *  window means nothing there and is not sent. */
export function searchFilterOpts(f: HubFilters): {
  sort: HubSort; period?: HubPeriod; baseModels?: string[];
} {
  const baseModels = baseModelsFor(f.families);
  return {
    sort: f.sort,
    ...(f.sort !== "Newest" && f.period !== "AllTime" ? { period: f.period } : {}),
    ...(baseModels.length ? { baseModels } : {}),
  };
}

/** Filters read back from storage are untrusted: anything unknown is dropped
 *  to the default, and a family the table no longer knows is dropped. */
export function sanitiseHubFilters(raw: unknown): HubFilters {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof HubFilters, unknown>>;
  const sort = (HUB_SORTS as readonly string[]).includes(r.sort as string)
    ? r.sort as HubSort : DEFAULT_HUB_FILTERS.sort;
  const period = HUB_PERIODS.some((p) => p.id === r.period)
    ? r.period as HubPeriod : DEFAULT_HUB_FILTERS.period;
  const families = Array.isArray(r.families)
    ? [...new Set(r.families.filter((f): f is string => typeof f === "string" && !!HUB_BASE_TAGS[f]))]
    : [];
  return { sort, period, families };
}

const LS_KEY = "qamba.hub.filters";

/** Remembered per MACHINE: what this person last browsed by is a fact about
 *  them at this screen, not about any project. */
export function loadHubFilters(): HubFilters {
  try { return sanitiseHubFilters(JSON.parse(localStorage.getItem(LS_KEY) ?? "null")); }
  catch { return { ...DEFAULT_HUB_FILTERS }; }
}

export function saveHubFilters(f: HubFilters): void {
  try { localStorage.setItem(LS_KEY, JSON.stringify(f)); } catch { /* storage disabled */ }
}

/** A short "what this search is narrowed to" line for the empty state, so a
 *  search that found nothing BECAUSE of a filter says so. */
export function filterSummary(f: HubFilters, chips: BaseChip[]): string | null {
  const bits: string[] = [];
  const names = f.families.map((id) => chips.find((c) => c.familyId === id)?.name ?? id);
  if (names.length) bits.push(`made for ${names.join(" or ")}`);
  if (f.sort !== "Newest" && f.period !== "AllTime") {
    bits.push(HUB_PERIODS.find((p) => p.id === f.period)?.label ?? f.period);
  }
  return bits.length ? bits.join(", ") : null;
}
