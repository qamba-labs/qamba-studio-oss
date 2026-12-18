// A style must not depend on which stylesheet happened to load later.
//
// The workspace's stylesheets do not load in one order: the dev server injects
// CSS in module order, which puts workspace.css AFTER redesign.css and
// batch.css (Workspace.tsx imports ContextPanel and BatchCompare before its
// own stylesheet), while the production preload list puts it BEFORE them —
// and the /ui harness, where most of the UI is reviewed, imports it first as
// well. So any two rules of equal specificity in two of those files that
// disagree on a property resolve differently in dev than in production and the
// harness. Two shapes of that bit, and each has a test below.
//
// 1. The element resets must stay at ZERO specificity.
//
// `.ws :where(button)` reads like a zero-specificity reset and is not: the
// `.ws` outside the :where() makes it (0,1,0), which TIES every single-class
// button rule, so whichever stylesheet loads later wins — and that is not the
// same file in every build. Under the dev server Workspace.tsx reaches its
// workspace.css import after ContextPanel (redesign.css) and BatchCompare
// (batch.css), so the storyboard's Retake / Edit scene, the shot rail's row
// actions and a project card's Share and Delete rendered flat; the production
// preload list happens to load workspace.css first, so they were fine there,
// while auth.css loads at startup in both and the share dialog's buttons were
// flat everywhere. The /ui harness imports workspace.css FIRST, so it showed
// all of them as designed. A reset is only order-proof when nothing outside
// :where() carries specificity.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CSS = readFileSync(new URL("../styles/workspace.css", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n")
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** Drop every `:where(...)` group (balanced), which contributes nothing. */
function outsideWhere(sel: string): string {
  let out = "";
  for (let i = 0; i < sel.length; i++) {
    if (sel.startsWith(":where(", i)) {
      let depth = 0;
      for (i += ":where".length; i < sel.length; i++) {
        if (sel[i] === "(") depth++;
        else if (sel[i] === ")" && --depth === 0) break;
      }
      continue;
    }
    out += sel[i];
  }
  return out;
}

function rulesMatching(body: RegExp): string[] {
  const sels: string[] = [];
  for (const m of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!body.test(m[2])) continue;
    sels.push(...m[1].split(/,(?![^(]*\))/).map((s) => s.trim()).filter(Boolean));
  }
  return sels;
}

test("every button reset in workspace.css is zero-specificity", () => {
  // The reset's signature: it strips a button back to nothing.
  const sels = rulesMatching(/border:\s*none;[\s\S]*background:\s*none;[\s\S]*padding:\s*0/);
  assert.ok(sels.length >= 2, `expected the .ws and portalled-surface resets, found ${sels.length}`);
  for (const s of sels) {
    const rest = outsideWhere(s).trim();
    // Only combinators and whitespace may survive outside :where().
    assert.match(rest, /^[\s>+~]*$/, `"${s}" carries specificity outside :where() ("${rest}") — it will tie a component class and win whenever this file loads later`);
  }
});

test("the link base colour is zero-specificity too", () => {
  // Same failure for links: at (0,1,1) it beat `.ws-primary` and turned a
  // link-styled button's text blue on its own blue fill.
  const sels = rulesMatching(/color:\s*(?:#F2C14E|var\(--acc\));\s*text-decoration:\s*none/i);
  assert.ok(sels.length >= 2, `expected the .ws and portalled-surface link rules, found ${sels.length}`);
  for (const s of sels) {
    assert.match(outsideWhere(s).trim(), /^[\s>+~]*$/, `"${s}" carries specificity outside :where()`);
  }
});

test("the form-control font reset is zero-specificity too", () => {
  // Worse than a tie: as `.ws button, .ws input, …` it was (0,1,1) and BEAT
  // every single-class rule in every build, so 26 controls whose class asks
  // for the mono face (.rs-chip, .sb-chip, .wz-fix, …) rendered in the UI
  // face. Matched on the whole rule — its body is only `font-family: inherit`
  // and its selector list names all four control types — so the old
  // comma-separated form is caught selector by selector.
  const heads = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => /^\s*font-family:\s*inherit;?\s*$/.test(m[2]))
    .map((m) => m[1].trim())
    .filter((h) => ["button", "input", "textarea", "select"].every((t) => new RegExp(`\\b${t}\\b`).test(h)));
  assert.ok(heads.length >= 2, `expected the .ws and portalled-surface font resets, found ${heads.length}`);
  for (const h of heads) {
    for (const s of h.split(/,(?![^(]*\))/).map((x) => x.trim()).filter(Boolean)) {
      const rest = outsideWhere(s).trim();
      assert.match(rest, /^[\s>+~]*$/, `"${s}" carries specificity outside :where() ("${rest}") — it beats a component class's font`);
    }
  }
});

test("outsideWhere keeps what a :where() does not cover", () => {
  assert.equal(outsideWhere(":where(.ws button)").trim(), "");
  assert.equal(outsideWhere(":where(.a, .b) :where(button)").trim(), "");
  assert.equal(outsideWhere(".ws :where(button)").trim(), ".ws");
  assert.equal(outsideWhere(":is(.a, .b) :where(button)").trim(), ":is(.a, .b)");
});

// 2. No selector is declared in two stylesheets whose order differs by build.
//
// An override written with the SAME selector as the rule it overrides, in a
// different file, is a tie that source order settles — measured four times at
// once: the collapsed scene row's dots strip (`.sb-collapsed .blocks`, so its
// overflow fix showed in production and the harness and not under the dev
// server) and the scene editor's phone layout (`.ws-beatcard`,
// `.ws-blockruler`, `.ws-blockruler .segs` inside a 560px media query, which
// adds no specificity). Change the base rule in place, or write the override
// with more specificity; never re-declare the same selector in another file.
// (No auth.css: this build has no account screens.)
const MOVABLE = ["redesign.css", "batch.css"];                   // before workspace.css in dev only
const FIXED = ["workspace.css", "timeline.css"];                   // the workspace's own sheets

function sheetRules(file: string): Map<string, Record<string, string>> {
  const css = readFileSync(new URL(`../styles/${file}`, import.meta.url), "utf8")
    .replace(/\r\n/g, "\n")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    // A keyframe step (`50% {…}`) is scoped to its @keyframes name, not a selector.
    .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  const out = new Map<string, Record<string, string>>();
  for (const m of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const props: Record<string, string> = {};
    for (const d of m[2].split(";")) {
      const i = d.indexOf(":");
      if (i > 0) props[d.slice(0, i).trim()] = d.slice(i + 1).trim();
    }
    for (const raw of m[1].split(/,(?![^(]*\))/)) {
      const sel = raw.trim().replace(/\s+/g, " ");
      if (sel) out.set(sel, { ...(out.get(sel) ?? {}), ...props });
    }
  }
  return out;
}

/** A shorthand and its longhands are one property for this purpose. */
const family = (p: string) =>
  ["padding", "margin", "border", "background", "flex", "font", "grid", "gap", "outline", "inset",
   "overflow", "transition", "text-decoration"].find((f) => p === f || p.startsWith(`${f}-`)) ?? p;

test("no selector is re-declared, with a different value, across sheets whose order differs by build", () => {
  const clashes: string[] = [];
  for (const mine of MOVABLE) {
    const a = sheetRules(mine);
    for (const theirs of FIXED) {
      const b = sheetRules(theirs);
      for (const [sel, pa] of a) {
        const pb = b.get(sel);
        if (!pb) continue;
        const fams = new Set(Object.keys(pb).map(family));
        const clash = Object.keys(pa).filter((k) => fams.has(family(k))
          && Object.keys(pb).some((k2) => family(k2) === family(k) && pb[k2] !== pa[k]));
        if (clash.length) clashes.push(`${sel} (${mine} vs ${theirs}: ${[...new Set(clash.map(family))].join(", ")})`);
      }
    }
  }
  assert.deepEqual(clashes, [], "same selector, same specificity, two files — it resolves differently in dev and production:\n  "
    + clashes.join("\n  "));
});
