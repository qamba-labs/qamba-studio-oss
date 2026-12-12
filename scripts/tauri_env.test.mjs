import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACCOUNT_SETTINGS, missingAccountSettings } from "./tauri_env.mjs";

// Vite reads the shell before any file, so a developer's exported value would
// answer for the empty checkout these cases describe.
for (const k of ACCOUNT_SETTINGS) delete process.env[k];

function checkout(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qamba-env-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}
const APP = { "src/lib/supabase.js": "" };
const BOTH = "VITE_SUPABASE_URL=https://x.supabase.co\nVITE_SUPABASE_ANON_KEY=k\n";

test("a fresh checkout with no .env is refused: that build opens blank", () => {
  assert.deepEqual(missingAccountSettings(checkout(APP)), ACCOUNT_SETTINGS);
});

test("a blank or half-filled .env is refused, naming what is missing", () => {
  assert.deepEqual(missingAccountSettings(checkout({ ...APP,
    ".env": "VITE_SUPABASE_URL=https://x.supabase.co\nVITE_SUPABASE_ANON_KEY=\n" })),
    ["VITE_SUPABASE_ANON_KEY"]);
});

test("either file Vite reads is enough", () => {
  assert.deepEqual(missingAccountSettings(checkout({ ...APP, ".env": BOTH })), []);
  assert.deepEqual(missingAccountSettings(checkout({ ...APP, ".env.local": BOTH })), []);
});

test("a build with no accounts in it needs neither", () => {
  assert.deepEqual(missingAccountSettings(checkout({ "src/main.tsx": "" })), []);
});
