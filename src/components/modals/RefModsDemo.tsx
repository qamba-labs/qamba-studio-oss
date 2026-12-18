// `/ui/refmods` — the reference-module flow on a bible sheet, against fixtures.
//
// Here for the reason `panel` and `blockaudio` are: the real screen is behind a
// sign-in, a project, a bible entry with drawn sheets and a render box, and its
// claims are ones a review has to SEE — a sheet grid is refused before anything
// is spent, the token bar fills and turns red over budget, a module's preview
// sits beside its facts, and "use in renders" is visibly off until switched on.
// `?fixture=empty` is an entry with no modules; `?fixture=running` shows a build
// in flight; `?fixture=failed` the last attempt's error.
//
// It CANNOT QUEUE and writes nothing: `enqueue` and `saveDoc` are seams, because
// a review screen that spends GPU time by being opened is exactly the failure
// the other harness screens' seams exist to prevent. Its pictures are drawn
// in-page (canvas -> data URL), so no fixture media ships with the repo.
import React, { useMemo, useState } from "react";
import BibleRefMods from "./BibleRefMods";
import type { Asset, BibleAsset, BibleEntry } from "../../lib/db/types";
import type { RefModule } from "../../lib/refmods";

function swatch(label: string, w: number, h: number, hue: number): string {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w / 8)); c.height = Math.max(1, Math.round(h / 8));
  const g = c.getContext("2d");
  if (!g) return "";
  g.fillStyle = `hsl(${hue} 35% 22%)`; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = `hsl(${hue} 55% 62%)`;
  g.beginPath(); g.arc(c.width / 2, c.height * 0.38, Math.min(c.width, c.height) * 0.18, 0, Math.PI * 2); g.fill();
  g.fillRect(c.width * 0.33, c.height * 0.56, c.width * 0.34, c.height * 0.38);
  g.fillStyle = "rgba(255,255,255,.9)"; g.font = `${Math.max(8, c.width / 9)}px sans-serif`;
  g.fillText(label, 4, c.height - 5);
  return c.toDataURL("image/png");
}

const SHEETS: [string, string, number, number, number][] = [
  ["f", "face", 1024, 1024, 210], ["b", "full_body", 768, 1344, 200],
  ["s", "side", 768, 1344, 190], ["o", "outfit", 1024, 1024, 30],
  ["t", "turnaround", 2316, 2694, 280], ["x", "ref", 180, 320, 120],
];

export default function RefModsDemo() {
  const fixture = new URLSearchParams(window.location.search).get("fixture") ?? "one";
  const urls = useMemo(() => Object.fromEntries(SHEETS.map(([id, role, w, h, hue]) =>
    [`refs/demo/${id}.png`, swatch(role, w, h, hue)])), []);
  const [mods, setMods] = useState<RefModule[]>(fixture === "empty" || fixture === "running" || fixture === "failed" ? [] : [{
    name: "qamba/demo0000/mira-vale", label: "Mira Vale, full identity", asset_id: "mf", b2_key: "refmods/demo/mira.safetensors",
    mode: "full", tokens: 2016, frames: 3, bytes: 612 * 1024, seconds: 41,
    preview_key: "refs/demo/f.png", created_at: "2026-09-23T15:00:00Z", active: fixture === "on", strength: 1,
    sources: ["f", "b", "o"], ref_resolution: 1024,
  }]);
  const [queued, setQueued] = useState<string | null>(null);
  const entry = {
    id: "demo-entry", project_id: "demo-project", kind: "character", name: "Mira Vale — flood gear",
    status: "confirmed", doc: { refmods: mods },
  } as unknown as BibleEntry;
  const links = SHEETS.map(([id, role], i) => ({ entry_id: "demo-entry", asset_id: id, role, slot: i === 5 ? 1 : 0 })) as unknown as BibleAsset[];
  const assets = new Map<string, Asset>(SHEETS.map(([id, , w, h]) => [id, {
    id, kind: "image", b2_key: `refs/demo/${id}.png`, project_id: "demo-project", width: w, height: h,
  } as unknown as Asset]));
  assets.set("mf", { id: "mf", kind: "file", b2_key: "refmods/demo/mira.safetensors" } as unknown as Asset);
  const jobs = fixture === "running"
    ? [{ id: "j1", status: "running", progress: 0.42, progress_note: "encoding 3 picture(s) · full", payload: { entry_id: "demo-entry" } }]
    : fixture === "failed"
      ? [{ id: "j0", status: "error", error_msg: "the reference-module node pack is not installed on this engine (MiniMaxH3RefModExtract) — infra/install_custom_nodes.sh installs it pinned", payload: { entry_id: "demo-entry" } }]
      : [];
  return (
    <div style={{ padding: 24, maxWidth: 420, margin: "0 auto" }}>
      <div className="mono" style={{ fontSize: 11, color: "var(--ink3)", marginBottom: 12 }}>
        /ui/refmods · fixture={fixture} · nothing here queues or writes
      </div>
      <BibleRefMods entry={entry} links={links} assets={assets} onChanged={() => {}} heading
        seams={{
          urlOf: (k) => urls[k] ?? "",
          jobs,
          enqueue: (async (j: { payload?: unknown }) => { setQueued(JSON.stringify(j.payload)); return {} as never; }) as never,
          saveDoc: async (doc) => setMods(((doc.refmods as RefModule[]) ?? [])),
        }} />
      {queued && <pre className="mono" data-testid="queued" style={{ fontSize: 11, color: "var(--ink)", whiteSpace: "pre-wrap" }}>would queue: {queued}</pre>}
    </div>
  );
}
