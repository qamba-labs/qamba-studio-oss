import assert from "node:assert/strict";
import { test } from "node:test";
import { heldFor } from "./dissolve.ts";

const c = (id: string, t: number, d: number) => ({ id, t_start_ms: t, duration_ms: d });

test("the clip that ends at the cut is the one held", () => {
  const lane = [c("a", 0, 2000), c("b", 2000, 1500), c("x", 5000, 500)];
  assert.equal(heldFor(lane, lane[1])?.id, "a");
});

test("a frame of slack either side still counts as touching", () => {
  const lane = [c("a", 0, 1990), c("b", 2000, 1500)];
  assert.equal(heldFor(lane, lane[1])?.id, "a");
});

test("across a gap the dissolve is from black: nothing is held", () => {
  const lane = [c("a", 0, 1000), c("b", 2000, 1500)];
  assert.equal(heldFor(lane, lane[1]), null);
  assert.equal(heldFor([c("b", 0, 1000)], c("b", 0, 1000)), null);
});

test("a clip starting after the cut is never the outgoing one", () => {
  const lane = [c("b", 2000, 1500), c("z", 2010, 10)];
  assert.equal(heldFor(lane, lane[0]), null);
});
