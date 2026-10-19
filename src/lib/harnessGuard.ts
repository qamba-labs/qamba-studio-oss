// Outbound-request policy for the DEV redesign harness (RedesignHarness.tsx).
// Pure, so node --test can pin it. The harness installs it over window.fetch
// BEFORE seeding: anything that could reach a paid or shared service — the
// studio's /api routes (director chat/brief/enhance, upload, pod), Supabase
// writes, edge functions, auth — is refused and recorded, so a component that
// tries to plan or generate fails loudly instead of spending.
export interface GuardRequest { url: string; method: string; origin: string; supabaseUrl?: string }

export function harnessRequestAllowed(r: GuardRequest): { ok: boolean; why?: string } {
  let u: URL;
  try { u = new URL(r.url, r.origin); } catch { return { ok: false, why: "unparseable url" }; }
  const method = r.method.toUpperCase();
  if (u.origin === r.origin) {
    // The DEV playback diagnostic (lib/playbackDiag.ts) posts to the Vite dev
    // server's own log sink. It reaches nothing paid or shared, and refusing
    // it painted a "blocked" banner over every harness screenshot.
    if (u.pathname === "/api/diag" || u.pathname === "/api/diag/cmd") return { ok: true };
    if (u.pathname.startsWith("/api/")) return { ok: false, why: "studio /api route" };
    return { ok: true };                                  // Vite modules, static assets
  }
  if (r.supabaseUrl && u.origin === new URL(r.supabaseUrl).origin) {
    if (u.pathname.startsWith("/functions/")) return { ok: false, why: "edge function" };
    if (u.pathname.startsWith("/auth/")) return { ok: false, why: "auth" };
    if (method !== "GET" && method !== "HEAD") return { ok: false, why: `supabase ${method}` };
    return { ok: true };                                  // anonymous reads only (RLS returns nothing)
  }
  return { ok: false, why: "cross-origin" };
}
