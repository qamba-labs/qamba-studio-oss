// WHEN a live query may run again, and how many of its runs may be in flight.
//
// Pure: no React, no DOM, no timers of its own — the clock is injected, so
// `node --test` drives it on a fake one (liveSchedule.test.ts). useLiveQuery is
// the only caller.
//
// WHY IT EXISTS. On 2026-09-25 one hidden tab took the Supabase API down for
// fifty minutes (72k REST requests; p50 30 ms -> 6-50 s; the pod's own calls
// timed out and two renders failed). Measured in the edge logs, the mechanism
// was entirely this layer:
//
//   * Every worker write re-ran the loaders bound to its table. The pod PATCHes
//     `jobs` progress about every 2.3 s and `pod_status` about every 5.3 s, and
//     each landed 0.4-1.2 s later as a full reload of the context panel (~16
//     REST calls) and the top bar (3) — 241 panel runs in five minutes while
//     responses were still fast, in a tab nobody was looking at.
//   * Nothing bounded how many runs were in flight. Every trigger started a new
//     run and the generation counter only DISCARDED the older result; it did
//     not stop its requests. Once latency rose, runs piled up by the dozen,
//     each still issuing its later rounds, and the pile-up is what made the
//     slowdown self-sustaining: at 05:15 there were 3,398 asset lookups from
//     five newly started runs — the backlog of runs started minutes earlier.
//   * Nothing paused while the page could not be seen.
//
// THE RULES, each pinned by a test:
//   1. SINGLE-FLIGHT. At most one run is in flight. A change that lands while
//      one is running is remembered, and exactly one more run starts when it
//      settles — however many changes arrived meanwhile. A slow server
//      therefore gets FEWER requests, not more.
//   2. A pending run COVERS new changes. A run that has not started yet will
//      read whatever changed before it starts, so a change arriving while one
//      is pending adds nothing.
//   3. PAINT-GATED. A re-run waits until the page can paint (useLiveQuery's
//      clock: not `document.hidden`, then one animation frame). A hidden tab —
//      or an embedded pane that is sized to nothing and never renders a frame,
//      which is what the storm tab was — makes no requests at all, and one run
//      catches it up the moment it is shown. The FIRST run is not gated: a
//      screen that mounts must load.
//   4. THROTTLED, optionally. `minIntervalMs` is a floor between the starts of
//      change-driven runs, for loaders that are expensive and whose picture
//      does not need every tick.
//   5. AN EXPLICIT REFRESH IS "NOW" (reload / invalidateTables — writes the
//      browser made itself). It skips the debounce and the throttle, and a run
//      already in flight is DISCARDED — it may have read before the write, and
//      showing its result would flash the old value — with one more run after
//      it. That is the flicker the generation counter was introduced to fix;
//      it survives here unchanged. A change-driven trigger does NOT discard:
//      runs are strictly sequential now, so a result is never older than the
//      one on screen, and discarding on every trigger is what starved the old
//      loop — under a steady stream of events on a slow server, no result was
//      ever shown.

export interface LiveClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Call `fn` once the page can next paint, and return a cancel. Where there
   *  is no page (node, SSR) call it at once. */
  whenPaintable(fn: () => void): () => void;
}

export interface LiveScheduleOptions {
  /** Quiet period after a change before running — a burst of row changes is
   *  one run, not one per row. */
  debounceMs: number;
  /** Floor between the STARTS of consecutive change-driven runs. 0 = none. */
  minIntervalMs: number;
}

export interface LiveSchedule {
  /** The first run — mount, a deps change, re-enabling. Immediate: neither
   *  debounced, throttled nor paint-gated. */
  start(): void;
  /** A row changed somewhere (realtime): debounced, throttled, paint-gated. */
  changed(): void;
  /** A poll tick: as `changed`, without the debounce. */
  tick(): void;
  /** An explicit refresh: see rule 5. */
  refresh(): void;
  dispose(): void;
}

const NONE = 0;
const CHANGE = 1;
const NOW = 2;

/**
 * @param run starts one run of the loader; its promise settles when the run
 *   has finished (success or failure — it should not reject, but a rejection
 *   is treated as settled).
 * @param discardInFlight makes the run currently in flight drop its result
 *   when it lands (useLiveQuery bumps its generation counter).
 */
export function createLiveSchedule(
  run: () => Promise<unknown>,
  discardInFlight: () => void,
  clock: LiveClock,
  opts: LiveScheduleOptions,
): LiveSchedule {
  let disposed = false;
  let inFlight = false;
  let pending = NONE;
  let debounce: unknown = null;
  let throttle: unknown = null;
  /** Non-null exactly while a run is waiting for the page to paint. */
  let paintCancel: (() => void) | null = null;
  let lastStart = -Infinity;

  const clearDebounce = () => {
    if (debounce !== null) { clock.clearTimer(debounce); debounce = null; }
  };
  const clearThrottle = () => {
    if (throttle !== null) { clock.clearTimer(throttle); throttle = null; }
  };

  function launch() {
    pending = NONE;
    inFlight = true;
    lastStart = clock.now();
    let p: Promise<unknown>;
    try {
      p = Promise.resolve(run());
    } catch {
      p = Promise.resolve();
    }
    p.then(settle, settle);
  }

  function settle() {
    inFlight = false;
    pump();
  }

  function pump() {
    if (disposed || inFlight || pending === NONE || paintCancel !== null) return;
    if (pending === CHANGE && opts.minIntervalMs > 0) {
      const wait = lastStart + opts.minIntervalMs - clock.now();
      if (wait > 0) {
        if (throttle === null) {
          throttle = clock.setTimer(() => { throttle = null; pump(); }, wait);
        }
        return;
      }
    }
    // A NOW that arrived during a throttle wait goes straight through.
    clearThrottle();
    let fired = false;
    const cancel = clock.whenPaintable(() => {
      fired = true;
      paintCancel = null;
      if (disposed || inFlight || pending === NONE) return;
      launch();
    });
    // `whenPaintable` may call back synchronously (no page); only a callback
    // still to come leaves anything to cancel.
    if (!fired) paintCancel = cancel;
  }

  function want(level: number) {
    if (disposed) return;
    if (level > pending) pending = level;
    pump();
  }

  function refresh() {
    if (disposed) return;
    clearDebounce();
    if (inFlight) discardInFlight();
    want(NOW);
  }

  return {
    start() {
      if (disposed) return;
      if (inFlight) { refresh(); return; }
      clearDebounce();
      clearThrottle();
      if (paintCancel) { paintCancel(); paintCancel = null; }
      launch();
    },
    changed() {
      if (disposed) return;
      // Rule 2: a run that has not started yet will read this change anyway.
      if (pending !== NONE) return;
      clearDebounce();
      debounce = clock.setTimer(() => { debounce = null; want(CHANGE); }, opts.debounceMs);
    },
    tick() {
      if (disposed || pending !== NONE) return;
      want(CHANGE);
    },
    refresh,
    dispose() {
      disposed = true;
      clearDebounce();
      clearThrottle();
      if (paintCancel) { paintCancel(); paintCancel = null; }
    },
  };
}
