// The live-query scheduler, on a fake clock. The last block REPLAYS the event
// stream measured in the edge logs on 2026-09-25 — the pod's `jobs` progress
// writes (~2.3 s apart) and `pod_status` heartbeats (~5.3 s apart) — against the
// pre-fix policy and this one, at the latency the API had before and during the
// storm. See the header of liveSchedule.ts for the incident itself.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createLiveSchedule, type LiveClock, type LiveScheduleOptions } from "./liveSchedule.ts";

/** Lets every pending promise callback run. */
const flush = () => new Promise<void>((r) => setImmediate(r));

/** A clock this test owns. Timers fire in time order when the test advances
 *  it; a "frame" is a timer 16 ms out, and it only happens while the page is
 *  paintable — which is exactly how a hidden tab or a zero-size pane behaves. */
class FakeClock implements LiveClock {
  t = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  paintable = true;
  private waiting = new Set<() => void>();

  now() { return this.t; }
  setTimer(fn: () => void, ms: number) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  }
  clearTimer(h: unknown) { this.timers.delete(h as number); }
  whenPaintable(fn: () => void) {
    let timer: unknown = null;
    const arm = () => { timer = this.setTimer(() => { this.waiting.delete(arm); fn(); }, 16); };
    if (this.paintable) arm(); else this.waiting.add(arm);
    return () => { this.waiting.delete(arm); if (timer !== null) this.clearTimer(timer); };
  }
  /** The page is shown again: every waiting frame is armed. */
  show() {
    this.paintable = true;
    for (const arm of [...this.waiting]) arm();
  }
  hide() { this.paintable = false; }

  async advanceTo(target: number) {
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.timers) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
      await flush();
    }
    this.t = target;
    await flush();
  }
  advance(ms: number) { return this.advanceTo(this.t + ms); }
}

/** A loader whose runs take `latency` ms on the fake clock, with counters. */
function harness(opts: Partial<LiveScheduleOptions> & { latency?: number } = {}) {
  const clock = new FakeClock();
  const stats = { starts: [] as number[], inFlight: 0, maxInFlight: 0, discards: 0 };
  const latency = opts.latency ?? 40;
  const run = () => {
    stats.starts.push(clock.now());
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    return new Promise<void>((res) => clock.setTimer(() => { stats.inFlight -= 1; res(); }, latency));
  };
  const s = createLiveSchedule(run, () => { stats.discards += 1; }, clock, {
    debounceMs: opts.debounceMs ?? 400, minIntervalMs: opts.minIntervalMs ?? 0,
  });
  return { clock, stats, s };
}

/* ── the rules ───────────────────────────────────────────────────────────── */

test("the first run starts at once — not debounced, not paint-gated", async () => {
  const { clock, stats, s } = harness();
  clock.hide();                       // a tab opened in the background still loads
  s.start();
  assert.deepEqual(stats.starts, [0]);
  await clock.advance(1000);
  assert.equal(stats.starts.length, 1);
});

test("a burst of changes is ONE run, after the quiet period", async () => {
  const { clock, stats, s } = harness({ latency: 40 });
  s.start();
  await clock.advance(100);
  for (let i = 0; i < 20; i++) { s.changed(); await clock.advance(50); }
  await clock.advance(1000);
  assert.equal(stats.starts.length, 2, "the mount run plus one for the whole burst");
});

test("SINGLE-FLIGHT: changes during a slow run are one trailing run, never a second in flight", async () => {
  const { clock, stats, s } = harness({ latency: 30_000 });
  s.start();
  // A render pass keeps writing while the first run is stuck on a slow API.
  for (let t = 1000; t < 29_000; t += 2300) { await clock.advanceTo(t); s.changed(); }
  await clock.advanceTo(29_999);
  assert.equal(stats.starts.length, 1, "nothing else starts while one is in flight");
  await clock.advanceTo(30_100);
  assert.equal(stats.starts.length, 2, "exactly one trailing run covers every change it missed");
  assert.equal(stats.maxInFlight, 1);
  assert.equal(stats.discards, 0, "a change-driven trigger does not throw the landing result away");
});

test("a change while a run is PENDING is covered by it — no second schedule", async () => {
  const { clock, stats, s } = harness({ latency: 40 });
  s.start();
  await clock.advance(100);
  clock.hide();
  s.changed();
  await clock.advance(500);            // debounced, now waiting for a frame
  for (let i = 0; i < 10; i++) { s.changed(); s.tick(); await clock.advance(300); }
  clock.show();
  await clock.advance(1000);
  assert.equal(stats.starts.length, 2, "one catch-up run, not one per change");
});

test("PAINT-GATED: a hidden page makes no requests, and one run catches it up when shown", async () => {
  const { clock, stats, s } = harness({ latency: 40 });
  s.start();
  await clock.advance(100);
  clock.hide();
  // Fifty minutes of a render pass writing progress into a tab nobody sees.
  for (let t = 200; t < 50 * 60_000; t += 2300) { await clock.advanceTo(t); s.changed(); }
  await clock.advanceTo(50 * 60_000);
  assert.equal(stats.starts.length, 1, "only the mount run");
  clock.show();
  await clock.advance(100);
  assert.equal(stats.starts.length, 2, "one frame after being shown, one run brings it current");
});

test("an explicit refresh is gated on paint too — the page is not looked at, so nothing is fetched", async () => {
  const { clock, stats, s } = harness({ latency: 40 });
  s.start();
  await clock.advance(100);
  clock.hide();
  s.refresh();
  s.refresh();
  await clock.advance(5000);
  assert.equal(stats.starts.length, 1);
  clock.show();
  await clock.advance(100);
  assert.equal(stats.starts.length, 2);
});

test("THROTTLED: a steady stream starts runs no closer than minIntervalMs", async () => {
  const { clock, stats, s } = harness({ latency: 40, minIntervalMs: 2000 });
  s.start();
  for (let t = 500; t < 20_000; t += 450) { await clock.advanceTo(t); s.changed(); s.tick(); }
  await clock.advanceTo(25_000);
  const gaps = stats.starts.slice(1).map((t, i) => t - stats.starts[i]);
  assert.ok(gaps.every((g) => g >= 2000), `gaps ${gaps.join(",")}`);
  assert.ok(stats.starts.length <= 13, `${stats.starts.length} runs in 25 s`);
});

test("a steady stream just over the debounce still refreshes — the throttle does not starve it", async () => {
  const { clock, stats, s } = harness({ latency: 40, minIntervalMs: 2000 });
  s.start();
  for (let t = 1000; t < 30_000; t += 2300) { await clock.advanceTo(t); s.changed(); }
  await clock.advanceTo(31_000);
  assert.ok(stats.starts.length >= 12, `${stats.starts.length} runs — every tick still lands`);
});

test("REFRESH is now: no debounce, no throttle, and the stale run in flight is discarded", async () => {
  const { clock, stats, s } = harness({ latency: 1000, minIntervalMs: 60_000 });
  s.start();
  await clock.advance(200);
  s.refresh();                          // a write the browser made while run 1 was reading
  assert.equal(stats.discards, 1, "run 1 may predate the write — its result must not be shown");
  assert.equal(stats.starts.length, 1, "and still nothing overlaps it");
  await clock.advanceTo(1000);          // run 1 settles (and is dropped)
  await clock.advance(20);              // one frame
  assert.equal(stats.starts.length, 2, "the refresh ran as soon as run 1 was out of the way");
  assert.equal(stats.starts[1] - stats.starts[0] < 60_000, true, "the throttle did not hold it");
  assert.equal(stats.maxInFlight, 1);
});

test("a refresh during a throttle wait goes straight through", async () => {
  const { clock, stats, s } = harness({ latency: 40, minIntervalMs: 10_000 });
  s.start();
  await clock.advance(1000);
  s.changed();
  await clock.advance(1000);            // debounced; now held by the throttle
  assert.equal(stats.starts.length, 1);
  s.refresh();
  await clock.advance(50);
  assert.equal(stats.starts.length, 2);
  await clock.advance(20_000);
  assert.equal(stats.starts.length, 2, "the change it pre-empted is not run a second time");
});

test("dispose stops everything, including a run waiting for a frame", async () => {
  const { clock, stats, s } = harness({ latency: 40 });
  s.start();
  await clock.advance(100);
  clock.hide();
  s.changed();
  await clock.advance(1000);
  s.dispose();
  clock.show();
  s.changed(); s.refresh(); s.tick();
  await clock.advance(5000);
  assert.equal(stats.starts.length, 1);
});

test("a loader that throws synchronously still settles, and the schedule keeps working", async () => {
  const clock = new FakeClock();
  let n = 0;
  const s = createLiveSchedule(() => { n += 1; if (n === 1) throw new Error("boom"); return Promise.resolve(); },
    () => {}, clock, { debounceMs: 400, minIntervalMs: 0 });
  s.start();
  await flush();
  s.changed();
  await clock.advance(1000);
  assert.equal(n, 2);
});

/* ── the replay ──────────────────────────────────────────────────────────── */

/** The worker's writes, at the cadence the edge logs recorded on 2026-09-25
 *  between 04:44:00 and 04:44:40Z: `jobs` progress PATCHes 2.1-2.7 s apart and
 *  `pod_status` heartbeats 5.1-5.5 s apart. Deterministic jitter so the test
 *  is repeatable. */
function workerWrites(minutes: number): number[] {
  const out: number[] = [];
  const end = minutes * 60_000;
  let j = 550, p = 5477, i = 0;
  while (j < end) { out.push(j); j += 2100 + ((i++ * 137) % 600); }
  i = 0;
  while (p < end) { out.push(p); p += 5100 + ((i++ * 89) % 400); }
  return out.sort((a, b) => a - b);
}

/** The loop as it was: every event restarted a 400 ms debounce, and when it
 *  fired a run started whether or not the last one had finished. */
async function oldPolicy(events: number[], latency: number) {
  const clock = new FakeClock();
  const stats = { starts: 0, inFlight: 0, maxInFlight: 0 };
  let debounce: unknown = null;
  const fire = () => {
    stats.starts += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    clock.setTimer(() => { stats.inFlight -= 1; }, latency);
  };
  for (const at of events) {
    await clock.advanceTo(at);
    if (debounce !== null) clock.clearTimer(debounce);
    debounce = clock.setTimer(() => { debounce = null; fire(); }, 400);
  }
  await clock.advanceTo((events.at(-1) ?? 0) + latency + 1000);
  return stats;
}

async function newPolicy(events: number[], latency: number, opts: { hidden?: boolean; minIntervalMs?: number } = {}) {
  const { clock, stats, s } = harness({ latency, minIntervalMs: opts.minIntervalMs ?? 0 });
  s.start();
  if (opts.hidden) clock.hide();
  for (const at of events) { await clock.advanceTo(at); s.changed(); }
  await clock.advanceTo((events.at(-1) ?? 0) + latency + 5000);
  return { starts: stats.starts.length, maxInFlight: stats.maxInFlight };
}

test("REPLAY, fast API: one reload per worker write before the fix; the throttle caps it after", async () => {
  const events = workerWrites(5);
  const before = await oldPolicy(events, 40);
  // What the logs showed for the panel in 04:35-04:40: one run per write.
  assert.ok(before.starts >= events.length * 0.8, `${before.starts} runs for ${events.length} writes`);
  const after = await newPolicy(events, 40, { minIntervalMs: 2000 });
  assert.equal(after.maxInFlight, 1);
  assert.ok(after.starts <= 5 * 60_000 / 2000 + 1, `${after.starts} runs in 5 minutes`);
});

test("REPLAY, degraded API (30 s responses): the old loop piles up, this one cannot", async () => {
  const events = workerWrites(10);
  const before = await oldPolicy(events, 30_000);
  // The self-sustaining part of the storm: dozens of runs in flight at once.
  assert.ok(before.maxInFlight >= 10, `old loop peaked at ${before.maxInFlight} in flight`);
  const after = await newPolicy(events, 30_000);
  assert.equal(after.maxInFlight, 1);
  assert.ok(after.starts <= 10 * 60_000 / 30_000 + 2,
    `${after.starts} runs — one per response time, not one per write`);
});

test("REPLAY, hidden tab: fifty minutes of writes cost the mount run and nothing else", async () => {
  const events = workerWrites(50);
  const before = await oldPolicy(events, 40);
  assert.ok(before.starts > 1000, `the old loop ran ${before.starts} times in a tab nobody could see`);
  const after = await newPolicy(events, 40, { hidden: true });
  assert.equal(after.starts, 1);
});

/* ── the hook, read from its source ──────────────────────────────────────── */
// useLiveQuery is React and a Supabase client, which `node --test` cannot load,
// so its wiring is pinned by reading it — the scoreTrack.test.ts approach. What
// matters is that NO path re-runs a loader except through the schedule: the
// storm was every trigger calling `run` directly.

const HOOK = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "useLiveQuery.ts"), "utf8")
  .replace(/\r\n/g, "\n")
  .replace(/^\s*\/\/.*$/gm, "");                     // comments name the old shape on purpose

test("useLiveQuery: realtime, polls, reload() and invalidateTables all go through the schedule", () => {
  assert.match(HOOK, /createLiveSchedule\(run,/, "the hook builds a schedule around its run");
  assert.match(HOOK, /const cb = \(\) => s\.changed\(\);/, "a realtime event is a change");
  assert.match(HOOK, /immediateOf\.set\(cb, \(\) => s\.refresh\(\)\)/, "invalidateTables is a refresh");
  assert.match(HOOK, /sched\.current\?\.tick\(\)/, "a poll tick is a tick");
  assert.match(HOOK, /const reload = useCallback\(\(\) => \{ sched\.current\?\.refresh\(\); \}/,
    "reload() is a refresh");
  assert.doesNotMatch(HOOK, /setTimeout\(run\b/, "no debounce that calls the loader directly");
  assert.doesNotMatch(HOOK, /reload: run\b/, "reload is never the raw run");
  assert.doesNotMatch(HOOK, /immediateOf\.set\(cb, run\)/, "invalidation never calls the raw run");
});

test("useLiveQuery: the browser clock pauses on document.hidden and waits for a frame", () => {
  const clock = HOOK.slice(HOOK.indexOf("const BROWSER_CLOCK"), HOOK.indexOf("export interface LiveQueryOptions"));
  assert.match(clock, /document\.hidden/);
  assert.match(clock, /requestAnimationFrame\(/);
  assert.match(clock, /visibilitychange/);
});
