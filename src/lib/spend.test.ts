import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chatLine, filterSpend, ledgerLine, optionsOf, spendTotals, splitSpend, tokensFromNote,
} from "./spend.ts";

test("a planner note names the model and both token counts", () => {
  const who = splitSpend("anthropic", "plan_storyboard claude-sonnet-5 — 12,400 in / 3,000 out", "llm");
  assert.deepEqual(who, { provider: "anthropic", model: "claude-sonnet-5" });
  assert.deepEqual(tokensFromNote("plan_storyboard claude-sonnet-5 — 12,400 in (8,000 cached) / 3,000 out"),
    { inn: 12400, out: 3000 });
});

test("a byok id keeps a colon that belongs to the model", () => {
  assert.deepEqual(
    splitSpend("byok:openai:local/qwen3:27b", null, "chat"),
    { provider: "openai", model: "local/qwen3:27b" },
  );
  assert.deepEqual(splitSpend("byok:anthropic", null, "chat"), { provider: "anthropic", model: "" });
});

test("elevenlabs books the model after the provider, and a hosted image is its own model", () => {
  assert.deepEqual(
    splitSpend("elevenlabs:eleven_v3", null, "api_generation"),
    { provider: "elevenlabs", model: "eleven_v3" },
  );
  assert.deepEqual(
    splitSpend("gpt-image-2", null, "api_generation"),
    { provider: "gpt-image-2", model: "gpt-image-2" },
  );
});

test("filters narrow by time, project, provider and text, and the totals follow", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const plan = ledgerLine({
    id: "1", project_id: "p1", category: "llm", provider: "anthropic",
    amount_usd: 1.5, quantity: 3000, unit: "tokens",
    note: "plan_storyboard claude-sonnet-5 — 12,000 in / 3,000 out",
    estimate: false, occurred_at: "2026-12-10T00:00:00Z",
  }, "Maine Coon");
  const voice = ledgerLine({
    id: "2", project_id: "p2", category: "api_generation", provider: "elevenlabs:eleven_v3",
    amount_usd: 0.24, quantity: 8000, unit: "credits",
    note: "character-cost header", estimate: true, occurred_at: "2026-11-01T00:00:00Z",
  }, "Other");
  const chat = chatLine({
    id: "m", tokens_in: 100, tokens_out: 40, cost_usd: null, created_at: "2026-12-15T00:00:00Z",
  }, { project_id: "p1", backend: "byok:openai:gpt-6-luna", title: "Arc" }, "Maine Coon");

  const all = [plan, voice, chat];
  const recent = filterSpend(all, {
    days: 30, projectId: "", category: "", provider: "", model: "", text: "",
  }, now);
  assert.deepEqual(recent.map((l) => l.id), ["1", "chat:m"]);

  const anthropic = filterSpend(all, {
    days: null, projectId: "p1", category: "", provider: "anthropic", model: "", text: "",
  }, now);
  assert.deepEqual(anthropic.map((l) => l.id), ["1"]);

  const found = filterSpend(all, {
    days: null, projectId: "", category: "", provider: "", model: "", text: "luna",
  }, now);
  assert.equal(found.length, 1);
  assert.equal(found[0].model, "gpt-6-luna");

  const tot = spendTotals(recent);
  assert.equal(tot.usd, 1.5);
  assert.equal(tot.tokens, 12_000 + 3_000 + 100 + 40);
  assert.equal(tot.credits, 0);
  assert.equal(tot.unpriced, 1);
  assert.deepEqual(optionsOf(all, "provider"), ["anthropic", "elevenlabs", "openai"]);
});

test("a zero estimate was never priced, and a zero price was free", () => {
  const flagged = ledgerLine({
    id: "u", project_id: "p", category: "llm", provider: "anthropic",
    amount_usd: 0, quantity: 10, unit: "tokens",
    note: "plan_storyboard claude-x — 4 in / 6 out",
    estimate: true, occurred_at: "2026-12-01T00:00:00Z",
  }, "P");
  assert.equal(flagged.amountUsd, null);
  assert.equal(flagged.tokensIn, 4);
  assert.equal(flagged.tokensOut, 6);
  const priced = ledgerLine({
    id: "e", project_id: "p", category: "api_generation", provider: "elevenlabs:eleven_v3",
    amount_usd: 0.24, quantity: 80, unit: "credits", note: null,
    estimate: true, occurred_at: "2026-12-01T00:00:00Z",
  }, "P");
  assert.equal(priced.amountUsd, 0.24);
  assert.equal(priced.credits, 80);
  const free = ledgerLine({
    id: "f", project_id: "p", category: "llm", provider: "ollama",
    amount_usd: 0, quantity: null, unit: null, note: null,
    estimate: false, occurred_at: "2026-12-01T00:00:00Z",
  }, "P");
  assert.equal(free.amountUsd, 0);
});

test("a free turn stays $0 and an unpriced one stays blank", () => {
  const free = chatLine(
    { id: "a", tokens_in: 1, tokens_out: 1, cost_usd: 0, created_at: "2026-12-01T00:00:00Z" },
    { project_id: null, backend: "ollama-local", title: null }, "",
  );
  assert.equal(free.amountUsd, 0);
  assert.equal(free.projectTitle, "No project");
  const blank = chatLine(
    { id: "b", tokens_in: 1, tokens_out: 1, cost_usd: null, created_at: "2026-12-01T00:00:00Z" },
    undefined, "P",
  );
  assert.equal(blank.amountUsd, null);
  assert.equal(spendTotals([free, blank]).usd, 0);
  assert.equal(spendTotals([free, blank]).unpriced, 1);
});
