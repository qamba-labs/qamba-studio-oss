// Fetch-and-subscribe: run an async loader, refetch (debounced) whenever one
// of the named tables changes.
//
// WHAT "CHANGES" MEANS HERE. Every write to a local project goes through
// `LocalStore`, whose change event calls `invalidateTables` — so a beat edit,
// a landing render and a queued job all reach every surface watching their
// table, with no socket in between. The visibility handler below is the
// escape hatch for the one thing an in-process event cannot cover: a laptop
// that slept mid-render and wants a fresh look at everything on waking.
//
// And WHEN a query re-runs is decided by liveSchedule.ts — one run in flight
// at a time, nothing while the page cannot paint, an optional throttle. Read
// its header before loosening any of that.
import { useCallback, useEffect, useRef, useState } from "react";
import { diag } from "../lib/playbackDiag";
import { createLiveSchedule, type LiveClock, type LiveSchedule } from "./liveSchedule";

const subs = new Map<string, Set<() => void>>();   // table -> invalidators
/** Debounced invalidator -> the hook's explicit refresh. `invalidateTables` is
 *  for writes the app made itself, and its whole point is "now" — but the cb
 *  registered in `subs` is the debounced one, so going through it would
 *  quietly add 400ms. This map lets invalidation skip the debounce while a
 *  burst of writes keeps it. It still goes through the hook's schedule, so it
 *  cannot start a second run in flight. */
const immediateOf = new Map<() => void, () => void>();
const hits = new Map<string, number>();   // dev diagnostics: events actually received

/** Call `cb` whenever any of `tables` changes. Returns an unsubscribe. */
export function subscribeTables(tables: string[], cb: () => void): () => void {
  for (const t of tables) {
    if (!subs.has(t)) subs.set(t, new Set());
    subs.get(t)!.add(cb);
  }
  return () => {
    for (const t of tables) subs.get(t)?.delete(cb);
  };
}

/** Re-run every live query bound to one of `tables`, now.
 *
 *  The local plane calls this on every write, which makes it the whole of
 *  "live" in this build: without it a project renders once and never moves. */
export function invalidateTables(tables: string[]) {
  const seen = new Set<() => void>();
  for (const t of tables) {
    hits.set(t, (hits.get(t) ?? 0) + 1);
    for (const cb of [...(subs.get(t) ?? [])]) {
      if (seen.has(cb)) continue;
      seen.add(cb);
      // Prefer the hook's undebounced fetch; fall back to the subscriber's own
      // callback for direct subscribeTables users (which debounce themselves).
      (immediateOf.get(cb) ?? cb)();
    }
  }
  if (import.meta.env.DEV) diag(`INVAL ${tables.join(",")} cbs=${seen.size}`);
}

/** Re-run every live query on screen. For the cases an in-process event
 *  structurally cannot cover: the machine was asleep, and whatever a background
 *  job wrote in the meantime landed while nothing was listening. */
function refetchAll() {
  const seen = new Set<() => void>();
  for (const set of subs.values()) for (const cb of set) if (!seen.has(cb)) { seen.add(cb); cb(); }
}

if (typeof window !== "undefined") {
  const heal = () => {
    if (document.visibilityState !== "visible") return;
    refetchAll();
  };
  document.addEventListener("visibilitychange", heal);
  window.addEventListener("online", heal);
}

/** Loader runs started and still in flight, keyed by the query's table list —
 *  how "which query is re-running, and how often" gets answered in a browser
 *  without instrumenting fetch. Dev builds only: see `__live` below. */
const runStats = new Map<string, { started: number; inFlight: number; peak: number }>();

// Dev-only handle, same rationale as __ws/__tl: lets a test fire an
// invalidation, count listeners and count loader runs. Stripped from prod
// builds.
if (import.meta.env.DEV) {
  (window as unknown as { __live?: unknown }).__live = {
    hits: () => Object.fromEntries(hits),
    listeners: () => Object.fromEntries([...subs].map(([t, s]) => [t, s.size])),
    fire: (t: string) => { for (const cb of [...(subs.get(t) ?? [])]) cb(); },
    runs: () => Object.fromEntries(runStats),
    resetRuns: () => runStats.clear(),
  };
}

/** The browser's clock for the schedule. `whenPaintable` is the pause: nothing
 *  re-runs while `document.hidden`, and then only on an animation frame — so a
 *  page the browser is not rendering (a background tab, a minimized desktop
 *  window, an embedded pane collapsed to nothing, which never fires a frame
 *  and never reports itself hidden either) fetches nothing until it is shown.
 *  A frame is ~16 ms on a visible page, so a live one does not notice. */
const BROWSER_CLOCK: LiveClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  whenPaintable(fn) {
    if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") {
      fn();
      return () => {};
    }
    let raf = 0;
    let done = false;
    const frame = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        // Hidden again by the time the frame came: `onVisible` re-arms it.
        if (done || document.hidden) return;
        done = true;
        document.removeEventListener("visibilitychange", onVisible);
        fn();
      });
    };
    const onVisible = () => { if (!document.hidden && !done) frame(); };
    document.addEventListener("visibilitychange", onVisible);
    if (!document.hidden) frame();
    return () => {
      done = true;
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisible);
    };
  },
};

export interface LiveQueryOptions {
  /** `false`: no subscription and no runs, and the last data is KEPT — for a
   *  query only one panel of a screen reads, so switching back to that panel
   *  shows what it had while it refreshes. Turning it back on runs at once.
   *  Default true. */
  enabled?: boolean;
  /** A floor, in ms, between the starts of change-driven re-runs. For a loader
   *  that is expensive and whose picture does not need every tick of a render
   *  pass. An explicit refresh (reload / invalidateTables) ignores it. Read
   *  when the query subscribes, like `debounceMs` — a constant per call site.
   *  Default 0. */
  minIntervalMs?: number;
}

/**
 * @param pollMs re-run on a timer as well as on invalidation. Zero (the
 * default) means invalidation only. Callers pass a poll interval *only while
 * work is in flight* (see LibraryView), so an idle screen still costs nothing.
 *
 * Every re-run — poll, `reload()`, `invalidateTables` — goes through one
 * schedule per query (liveSchedule.ts): at most one run in flight, none while
 * the page cannot paint, and `opts.minIntervalMs` apart if asked.
 */
export function useLiveQuery<T>(
  loader: () => Promise<T>,
  tables: string[],
  deps: unknown[] = [],
  debounceMs = 400,
  pollMs = 0,
  opts: LiveQueryOptions = {},
): { data: T | null; error: Error | null; loading: boolean; reload: () => void } {
  const enabled = opts.enabled ?? true;
  const minIntervalMs = opts.minIntervalMs ?? 0;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  // "No load has settled for the CURRENT deps yet." Background refetches do not
  // flip it back — only a deps change does — so surfaces can show a spinner on
  // first open without flashing one on every tick.
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);
  // Request sequencing. A run's result is applied only if it is still the
  // newest one started: a deps change starts a new run, and an explicit
  // refresh bumps this so a run that may have read BEFORE the write is dropped
  // when it lands. That is the "my edit showed, reverted for a moment, then
  // came back" flicker. The schedule makes runs sequential, so this no longer
  // has to arbitrate between overlapping runs — there are none.
  const gen = useRef(0);
  const sched = useRef<LiveSchedule | null>(null);
  /** Which `run` the current `loading` state is about — see the effect. */
  const loadingFor = useRef<unknown>(null);
  const statKey = tables.join(",") || "(none)";

  const run = useCallback((): Promise<void> => {
    const g = ++gen.current;
    let p: Promise<T>;
    try {
      p = loader();
    } catch (e) {
      p = Promise.reject(e);
    }
    const stat = import.meta.env.DEV ? countRun(statKey) : null;
    return p.then(
      (d) => {
        if (!alive.current || g !== gen.current) return;
        setData(d);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (!alive.current || g !== gen.current) return;
        setError(e as Error);
        setLoading(false);
      },
    ).finally(() => { if (stat) stat.inFlight -= 1; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    // A deps change is a new question, so it is loading again. Toggling
    // `enabled` is not — the answer on screen still belongs to these deps.
    if (loadingFor.current !== run) {
      loadingFor.current = run;
      setLoading(true);
    }
    if (!enabled) return;
    alive.current = true;
    const s = createLiveSchedule(run, () => { gen.current += 1; }, BROWSER_CLOCK,
      { debounceMs, minIntervalMs });
    sched.current = s;
    const cb = () => s.changed();
    const off = subscribeTables(tables, cb);
    immediateOf.set(cb, () => s.refresh());
    s.start();
    return () => {
      alive.current = false;
      immediateOf.delete(cb);
      off();
      s.dispose();
      if (sched.current === s) sched.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run, enabled]);

  useEffect(() => {
    if (!pollMs || !enabled) return;
    const id = setInterval(() => { if (alive.current) sched.current?.tick(); }, pollMs);
    return () => clearInterval(id);
  }, [pollMs, run, enabled]);

  // Stable, and a refresh rather than a raw run: a caller reloading after its
  // own write gets the "now" treatment, never a second run in flight.
  const reload = useCallback(() => { sched.current?.refresh(); }, []);

  return { data, error, loading, reload };
}

function countRun(key: string) {
  let s = runStats.get(key);
  if (!s) { s = { started: 0, inFlight: 0, peak: 0 }; runStats.set(key, s); }
  s.started += 1;
  s.inFlight += 1;
  s.peak = Math.max(s.peak, s.inFlight);
  return s;
}
