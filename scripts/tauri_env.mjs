// Whether a desktop build made HERE would open to anything but a blank window.
//
// THE MAC 0.2.5 DID NOT, AND NOTHING SAID SO. It was built in a fresh worktree,
// which has no `.env` (git does not carry one), so Vite compiled
// `createClient(undefined)`. That throws while main.tsx's imports are still
// loading: no screen, no Sentry report, and no update check either, so the
// copy could not even replace itself. The build, the signature, the
// notarization and the publish all passed.
//
// Asked of Vite's own `loadEnv`, so the answer is the one the build will get
// (.env, .env.local, .env.production, then the shell). Inert where
// src/lib/supabase.js is absent: the open-source build has no accounts.
import fs from "node:fs";
import path from "node:path";
import { loadEnv } from "vite";

export const ACCOUNT_SETTINGS = ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"];

/** The settings this checkout's desktop build needs and does not have. */
export function missingAccountSettings(root) {
  if (!fs.existsSync(path.join(root, "src", "lib", "supabase.js"))) return [];
  const env = loadEnv("production", root, "VITE_");
  return ACCOUNT_SETTINGS.filter((k) => !env[k]?.trim());
}
