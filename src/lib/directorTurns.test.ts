import { test } from "node:test";
import assert from "node:assert/strict";
import { turnActions, type TurnRow } from "./directorTurns.ts";

const ops = (c: unknown) => (Array.isArray(c) ? (c as any[]) : null);
const u = (id: string): TurnRow => ({ id, role: "user", content: "q" });
const a = (id: string, content: unknown = null, streaming = false): TurnRow =>
  ({ id, role: "assistant", content, streaming });

test("changes land on the user message that asked, not the next one", () => {
  const m = turnActions([u("u1"), a("a1", [{ op: 1 }]), u("u2"), a("a2")], ops);
  assert.deepEqual(m.get("u1")!.ops, [{ op: 1 }]);
  assert.equal(m.get("u2")!.ops, null);
  assert.equal(m.get("u1")!.isLast, false);
  assert.equal(m.get("u2")!.isLast, true);
});

test("several replies in one turn merge in order and revert from the newest", () => {
  const m = turnActions([u("u1"), a("a1", [{ op: 1 }]), a("a2", [{ op: 2 }])], ops);
  assert.deepEqual(m.get("u1")!.ops, [{ op: 1 }, { op: 2 }]);
  assert.equal(m.get("u1")!.lastReplyId, "a2");
  assert.equal(m.get("u1")!.isLast, true);
});

test("a streaming reply marks its turn as settling", () => {
  const m = turnActions([u("u1"), a("a1", [{ op: 1 }], true)], ops);
  assert.equal(m.get("u1")!.settling, true);
});

test("an unanswered question has no replies and is not 'last' as a turn", () => {
  const m = turnActions([u("u1"), a("a1"), u("u2")], ops);
  assert.equal(m.get("u2")!.lastReplyId, null);
  assert.equal(m.get("u2")!.isLast, false);
});

test("replies before any question belong to nobody", () => {
  const m = turnActions([a("a0", [{ op: 9 }]), u("u1")], ops);
  assert.equal(m.size, 1);
  assert.equal(m.get("u1")!.ops, null);
});
