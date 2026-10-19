import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_HUB_FILTERS, baseChips, baseModelsFor, filterSummary, sanitiseHubFilters,
  searchFilterOpts,
} from "./hubBrowse.ts";
import { FAMILIES, variantFiles } from "./engineCatalog.ts";

test("the default filters send exactly what the hub always sent", () => {
  assert.deepEqual(searchFilterOpts(DEFAULT_HUB_FILTERS), { sort: "Most Downloaded" });
});

test("a family sends every tag filed under it, in the API's own casing", () => {
  const bm = baseModelsFor(["sdxl"]);
  for (const t of ["SDXL 1.0", "Pony", "Illustrious", "NoobAI"]) assert.ok(bm.includes(t), t);
  assert.ok(!bm.some((t) => t === t.toLowerCase()));
  assert.deepEqual(baseModelsFor(["minimax-h3", "minimax-h3"]), ["MiniMax H3"]);
  assert.deepEqual(baseModelsFor(["not-a-family"]), []);
});

test("Newest ranks by date, so no period window is sent with it", () => {
  assert.equal(searchFilterOpts({ sort: "Newest", period: "Week", families: [] }).period, undefined);
  assert.equal(searchFilterOpts({ sort: "Highest Rated", period: "Week", families: [] }).period, "Week");
});

test("families installed on this machine come first, and nothing is guessed on the web", () => {
  const h3 = FAMILIES.find((f) => f.id === "minimax-h3")!;
  const have = new Set(variantFiles(h3, h3.variants[0]).map((f) => f.filename));
  const chips = baseChips(have);
  assert.equal(chips[0].familyId, "minimax-h3");
  assert.ok(chips[0].installed);
  assert.ok(baseChips(null).every((c) => !c.installed));
  // every chip is a family the tag table can actually send something for
  assert.ok(baseChips(null).every((c) => c.tags.length > 0));
});

test("stored filters are untrusted input", () => {
  assert.deepEqual(sanitiseHubFilters(null), DEFAULT_HUB_FILTERS);
  assert.deepEqual(
    sanitiseHubFilters({ sort: "Loudest", period: "Epoch", families: ["sdxl", "sdxl", 3, "gone"] }),
    { sort: "Most Downloaded", period: "AllTime", families: ["sdxl"] });
});

test("the summary says a filter is why a search came back thin", () => {
  const chips = baseChips(null);
  assert.equal(filterSummary(DEFAULT_HUB_FILTERS, chips), null);
  assert.match(filterSummary({ sort: "Most Downloaded", period: "Month", families: ["krea2"] }, chips) ?? "",
    /Krea 2.*this month/);
});
