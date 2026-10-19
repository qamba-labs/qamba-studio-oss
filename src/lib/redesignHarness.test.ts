// The redesign harness (src/components/harness/RedesignHarness.tsx) renders
// real components against a seeded LOCAL project with no session. Its safety
// rests on one fact: nothing it mounts starts the local worker, so a job row
// written into the fixture project is never claimed — no pod, no provider, no
// ComfyUI. Workspace is what starts that worker, so it must never be imported
// here, and the screens must stay behind the DEV-only /ui/ route.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const code = (s: string) => s.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

test("the harness never mounts Workspace or starts the local worker", () => {
  const src = code(read("../components/harness/RedesignHarness.tsx"));
  // LibraryView is imported from routes/Workspace as a NAMED export; the
  // default Workspace (which starts the local worker) must never be mounted.
  assert.doesNotMatch(src, /import\s+Workspace\b/);
  assert.doesNotMatch(src, /<Workspace\b/);
  assert.doesNotMatch(src, /localWorker|startLocalWorker/);
  assert.doesNotMatch(src, /enqueueJob|queueBlockRender|queueTimelineRender/);
});

test("the harness seeds a LOCAL project, never a cloud one", () => {
  const src = code(read("../components/harness/RedesignHarness.tsx"));
  assert.match(src, /storage:\s*"local"/);
  assert.doesNotMatch(src, /storage:\s*"cloud"/);
});

test("every redesign screen is registered on the DEV-only harness route", () => {
  const dp = read("../routes/DesktopPreview.tsx");
  for (const s of ["storyboard", "sceneeditor", "settings", "shots", "wizbrief", "renderstep", "projects", "library", "batch"]) {
    assert.match(dp, new RegExp(`\\n  ${s}: \\(\\) =>`), `missing /ui/${s}`);
  }
  const main = read("../main.tsx");
  assert.match(main, /import\.meta\.env\.DEV && location\.pathname\.startsWith\("\/ui\/"\)/);
});

import { harnessRequestAllowed as allow } from "./harnessGuard.ts";
const O = "http://localhost:5173", S = "https://proj.supabase.co";
test("the harness guard refuses every paid or shared-service request", () => {
  for (const [url, method] of [
    ["/api/director/brief", "POST"], ["/api/director/chat", "POST"], ["/api/upload-url", "POST"],
    ["/api/pod", "GET"], [`${S}/rest/v1/jobs`, "POST"], [`${S}/rest/v1/beats?id=eq.1`, "PATCH"],
    [`${S}/rest/v1/assets`, "DELETE"], [`${S}/functions/v1/hosted`, "POST"], [`${S}/auth/v1/token`, "POST"],
    ["https://api.openai.com/v1/responses", "POST"], ["http://127.0.0.1:8188/prompt", "POST"],
  ] as const) assert.equal(allow({ url, method, origin: O, supabaseUrl: S }).ok, false, `${method} ${url}`);
});
test("the harness guard allows only app assets and anonymous Supabase reads", () => {
  assert.equal(allow({ url: "/src/main.tsx", method: "GET", origin: O, supabaseUrl: S }).ok, true);
  assert.equal(allow({ url: `${S}/rest/v1/model_catalog_visible`, method: "GET", origin: O, supabaseUrl: S }).ok, true);
  // The dev server's own playback-diagnostic sink, and nothing else under /api.
  assert.equal(allow({ url: "/api/diag", method: "POST", origin: O, supabaseUrl: S }).ok, true);
  assert.equal(allow({ url: "/api/diagnostics", method: "POST", origin: O, supabaseUrl: S }).ok, false);
});
test("the harness asserts DEV + mocked bridge and installs the guard before seeding", () => {
  const src = code(read("../components/harness/RedesignHarness.tsx"));
  const seed = src.indexOf("export function seedFixture");
  assert.ok(seed > 0 && src.indexOf("assertSafe();", seed) > seed, "seedFixture must call assertSafe first");
  assert.match(src, /import\.meta\.env\.DEV/);
  assert.match(src, /__TAURI__\?\.mock/);
  assert.doesNotMatch(src, /setActiveLocalProject\(null\)/, "missing path must not fall through to the cloud plane");
});

test("/ui/renderstep opens the wizard at step 4 through the typed DEV seam", () => {
  const src = code(read("../components/harness/RedesignHarness.tsx"));
  assert.match(src, /export const RENDER_STEP = \{ initialStep: 4 \} as const/);
  assert.match(src, /renderFixture=\{RENDER_STEP\}/);
  const wiz = read("../components/modals/WizardModal.tsx");
  assert.match(wiz, /import\.meta\.env\.DEV && renderFixture\?\.initialStep === 4/);
});

test("the harness guards XMLHttpRequest as well as fetch", () => {
  const src = code(read("../components/harness/RedesignHarness.tsx"));
  assert.match(src, /XMLHttpRequest\.prototype\.open = function/);
  assert.match(src, /XMLHttpRequest\.prototype\.send = function/);
});

test("the batch demo never enqueues or reaches Supabase", () => {
  const src = code(read("../components/shell/BatchPanelDemo.tsx"));
  assert.doesNotMatch(src, /enqueueJob|supabase|liveBatchDeps\.enqueue|liveBatchDeps\.loadJobs/);
});
