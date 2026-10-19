// The quote hook (COSTU-55): no price is shown until a billing service answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { quoteFor, setQuoteProvider, type QuoteRequest } from "./quotes.ts";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const REQ: QuoteRequest = { projectId: "p", scope: "scene", id: "s1", stage: "video" };

test("with no billing service there is no quote — never an estimate", () => {
  assert.equal(quoteFor(REQ), null);
  assert.equal(quoteFor({ ...REQ, stage: "images" }), null);
  assert.equal(quoteFor({ ...REQ, scope: "episode", stage: "episode" }), null);
});

test("a provider is the single place prices come from, and clearing it goes back to none", () => {
  setQuoteProvider((r) => (r.stage === "video" ? { amountUsd: 1.5, basis: "test" } : null));
  try {
    assert.deepEqual(quoteFor(REQ), { amountUsd: 1.5, basis: "test" });
    assert.equal(quoteFor({ ...REQ, stage: "images" }), null);
  } finally {
    setQuoteProvider(null);
  }
  assert.equal(quoteFor(REQ), null);
});

test("an empty slot renders only a hidden marker, not a zero or a placeholder price", () => {
  const src = read("../components/ui/QuoteSlot.tsx");
  assert.match(src, /if \(!q\) return <span data-quote-slot=\{`[^`]+`\} hidden \/>/);
});

test("the storyboard places a slot per scene for each stage, and one for the episode", () => {
  const src = read("../components/shell/StoryboardView.tsx");
  assert.match(src, /<QuoteSlot [^>]*scope="episode"[^>]*stage="video"/);
  assert.match(src, /<QuoteSlot [^>]*scope="scene"[^>]*stage="video"/);
  assert.match(src, /<QuoteSlot [^>]*scope="scene"[^>]*stage="images"/);
});
