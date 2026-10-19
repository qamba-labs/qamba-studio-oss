// The catalog rows the DEV harness primes, because `model_catalog_visible`
// answers with nothing when signed out — a real state, and not the one a
// model-dependent layout is reviewed in. Shared by DesktopPreview (primes at
// import, for /ui/engine) and RedesignHarness, which primes AGAIN once its
// fixture is seeded: `lib/auth` resets the catalog cache on its first identity
// read (undefined -> signed out), which lands after the import-time prime and
// would otherwise leave every project-default picker printing a raw id.
import type { ModelCatalogRow } from "../../lib/db/types";

/** The hosted rows the API-keys tab lights up, primed so `/ui/engine` can show
 *  a model list with no session. `model_catalog_visible` answers with nothing
 *  when signed out — a real state, and not the one you want to review a
 *  key-dependent layout in. Same escape hatch, and same reason, as
 *  `/ui/panel`'s. Ids and providers match `sync_model_catalog.py`;
 *  `byokCatalog.test.ts` is what keeps that true. */
export const HOSTED_FIXTURE: ModelCatalogRow[] = ([
  ["gpt-image-2", "openai", "GPT Image 2", "image", 0.06],
  ["gpt-image-1.5", "openai", "GPT Image 1.5", "image", 0.07],
  ["nano-banana-2", "google", "Nano Banana 2", "image", 0.067],
  ["nano-banana-2-lite", "google", "Nano Banana 2 Lite", "image", 0.0336],
  ["nano-banana-pro", "google", "Nano Banana Pro", "image", 0.134],
  ["fal-h3-2k", "fal", "MiniMax H3 via fal · 2K", "video", 0.26],
  ["seedream-5-pro", "fal", "Seedream 5.0 Pro", "image", 0.075],
] as const).map(([id, provider, display_name, kind, usd]) => ({
  id, family: "demo", display_name, kind: kind as "image" | "video", provider,
  modes: kind === "video" ? ["t2v", "i2v"] : ["t2i", "edit"],
  sizes: null, max_seconds: kind === "video" ? 15 : null,
  fps: kind === "video" ? 24 : null,
  frame_base: null, frame_rem: null, dim_step: null,
  pricing: { unit: kind === "video" ? "second" : "image", usd },
  capabilities: {}, enabled: false, sort: 1,
}));
/** The studio's two DEFAULT rows — `resolveDefaults`' fallbacks — so a screen
 *  that shows a project's defaults (the settings rail, the wizard) names the
 *  model and its frame rate instead of printing a raw catalog id. Ids, names
 *  and figures match `sync_model_catalog.py`. */
export const STUDIO_FIXTURE = [
  { id: "krea2-local", family: "krea2", display_name: "Krea 2 Turbo", kind: "image",
    provider: "local", modes: ["t2i", "r2i"], sizes: null, max_seconds: null, fps: null,
    frame_base: null, frame_rem: null, dim_step: null, pricing: {}, capabilities: {},
    enabled: true, sort: 50 },
  { id: "h3-turbo-local", family: "minimax-h3", display_name: "MiniMax H3 · Turbo", kind: "video",
    provider: "local", modes: ["t2v", "i2v", "flf", "r2v"], sizes: null, max_seconds: 15, fps: 24,
    frame_base: 17, frame_rem: 5, dim_step: 32, pricing: {}, capabilities: {},
    enabled: true, sort: 9 },
] as unknown as ModelCatalogRow[];

export const HARNESS_CATALOG: ModelCatalogRow[] = [...HOSTED_FIXTURE, ...STUDIO_FIXTURE];
