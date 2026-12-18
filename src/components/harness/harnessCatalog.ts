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
 *  `/ui/panel`'s. Ids, providers and names match `sync_model_catalog.py`,
 *  and every id has a `HOSTED_SPECS` entry so a key really lights it up;
 *  `byokCatalog.test.ts` is what keeps both true. */
export const HOSTED_FIXTURE: ModelCatalogRow[] = ([
  ["gpt-image-2.6-sunburst", "openai", "GPT Image 2.6 Sunburst", "image", 0.06],
  ["gpt-image-2.6-flare", "openai", "GPT Image 2.6 Flare", "image", 0.06],
  ["nano-banana-2.1", "google", "Nano Banana 2.1", "image", 0.0336],
  ["nano-banana-pro", "google", "Nano Banana Pro", "image", 0.134],
  ["fal-h3-2k", "fal", "MiniMax H3 via fal · 2K", "video", 0.26],
  ["grok-imagine-image-2.0", "xai", "Grok Imagine Image 2.0", "image", 0.06],
  ["grok-imagine-video-1.5", "xai", "Grok Imagine Video 1.5", "video", 0.14],
  ["grok-imagine-video-1.5-lite", "xai", "Grok Imagine Video 1.5 Lite", "video", 0.03],
  ["kling-image-4.0", "kling", "Kling Image 4.0", "image", 0.063],
  ["kling-4.0", "kling", "Kling 4.0", "video", 0.235],
  ["kling-4.0-flash", "kling", "Kling 4.0 Flash", "video", 0.094],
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
