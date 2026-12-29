// Which company makes a model, so a picker can show the maker's real logo.
//
// Pure (no asset imports) so `node --test` can check the mapping; the SVG
// files live in src/assets/brands and are resolved by `BrandIcon`. The logos
// are LobeHub's `@lobehub/icons-static-svg` (MIT), copied in rather than
// depended on — sixteen small files against a 950-icon package.
//
// A logo here identifies whose model it is; it is the same use a model
// gallery makes of it. Nothing on the page claims to BE that company.

export type Brand =
  | "minimax" | "bytedance" | "alibaba" | "qwen" | "gemini" | "openai" | "claude"
  | "lightricks" | "krea" | "bfl" | "sensenova" | "stability" | "ollama"
  | "elevenlabs" | "atlascloud" | "fal"
  | "kling" | "fish" | "breeze" | "suno" | "yue2" | "acestep" | "meta" | "ideogram" | "openmoss"
  | "pixverse" | "mureka";

/** The file each brand renders from, and whether it is single-colour. A
 *  single-colour mark is drawn as a mask over `currentColor`, so it follows
 *  the theme; the coloured ones keep their own palette. */
export const BRAND_FILE: Record<Brand, { file: string; ext?: "svg" | "png"; mono: boolean; label: string }> = {
  minimax: { file: "minimax-color", mono: false, label: "MiniMax" },
  bytedance: { file: "bytedance-color", mono: false, label: "ByteDance" },
  alibaba: { file: "alibaba-color", mono: false, label: "Alibaba" },
  qwen: { file: "qwen-color", mono: false, label: "Qwen" },
  gemini: { file: "gemini-color", mono: false, label: "Google" },
  openai: { file: "openai", mono: true, label: "OpenAI" },
  claude: { file: "claude-color", mono: false, label: "Anthropic" },
  lightricks: { file: "lightricks", mono: true, label: "Lightricks" },
  krea: { file: "krea", mono: true, label: "Krea" },
  bfl: { file: "bfl", mono: true, label: "Black Forest Labs" },
  sensenova: { file: "sensenova-color", mono: false, label: "SenseTime" },
  stability: { file: "stability-color", mono: false, label: "Stability AI" },
  ollama: { file: "ollama", mono: true, label: "Ollama" },
  elevenlabs: { file: "elevenlabs", mono: true, label: "ElevenLabs" },
  atlascloud: { file: "atlascloud", mono: true, label: "Atlas Cloud" },
  fal: { file: "fal-color", mono: false, label: "fal" },
  kling: { file: "kling-color", mono: false, label: "Kling" },
  fish: { file: "fishaudio", mono: true, label: "Fish Audio" },
  breeze: { file: "breeze", ext: "png", mono: true, label: "BreezeBlue" },
  suno: { file: "suno", mono: true, label: "Suno" },
  yue2: { file: "yue2-color", mono: false, label: "YuE2" },
  acestep: { file: "acestep", ext: "png", mono: false, label: "ACE-Step" },
  meta: { file: "meta-color", mono: false, label: "Meta" },
  ideogram: { file: "ideogram", mono: true, label: "Ideogram" },
  openmoss: { file: "openmoss", ext: "png", mono: false, label: "OpenMOSS" },
  pixverse: { file: "pixverse-color", mono: false, label: "PixVerse" },
  mureka: { file: "mureka", ext: "png", mono: false, label: "Mureka" },
};

/** First match wins, so a more specific prefix goes above a broader one. */
const BY_FAMILY: [string, Brand][] = [
  ["minimax", "minimax"], ["music3", "minimax"], ["h3", "minimax"],
  ["seedance", "bytedance"], ["seedream", "bytedance"], ["seedvr", "bytedance"],
  ["wan", "alibaba"], ["happywan", "alibaba"], ["qwen", "qwen"],
  ["gemini", "gemini"], ["openai", "openai"], ["gpt", "openai"],
  ["ltx", "lightricks"], ["krea", "krea"], ["flux", "bfl"],
  ["sensenova", "sensenova"], ["stable-audio", "stability"], ["sdxl", "stability"],
  ["elevenlabs", "elevenlabs"],
  ["kling", "kling"], ["fish", "fish"], ["drama", "fish"], ["breeze", "breeze"],
  ["suno", "suno"], ["yue", "yue2"], ["acestep", "acestep"], ["ace-step", "acestep"],
  ["muse", "meta"], ["ideogram", "ideogram"], ["moss", "openmoss"],
  ["pixverse", "pixverse"], ["mureka", "mureka"],
];

/** The maker of a catalogue row: by family, then by provider. Null when the
 *  studio has no logo for it (a community finetune, say), and the caller then
 *  draws its own generic glyph rather than a wrong company's mark. */
export function brandForModel(m: { family?: string | null; provider?: string | null; id?: string }): Brand | null {
  const fam = (m.family ?? "").toLowerCase();
  const hit = BY_FAMILY.find(([k]) => fam.startsWith(k));
  if (hit) return hit[1];
  const prov = (m.provider ?? "").toLowerCase();
  if (prov === "openai") return "openai";
  if (prov === "google") return "gemini";
  if (prov === "minimax") return "minimax";
  if (prov === "alibaba") return "alibaba";
  if (prov === "elevenlabs") return "elevenlabs";
  if (prov === "fish") return "fish";
  return null;
}

/** The maker of a director backend, read off its id — the model's vendor, not
 *  the route it travels (a Claude model on the studio's account is still
 *  Claude). `auto` is a router and has no maker. */
export function brandForBackend(id: string | null | undefined): Brand | null {
  const s = (id ?? "").toLowerCase();
  if (!s || s === "auto") return null;
  if (s.includes("ollama")) return "ollama";
  if (s.includes("claude") || s.includes("anthropic")) return "claude";
  if (s.includes("gemini") || s.includes("google")) return "gemini";
  if (s.includes("gpt") || s.includes("openai")) return "openai";
  return null;
}
