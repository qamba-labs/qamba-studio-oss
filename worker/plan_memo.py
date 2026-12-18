"""Paid planning answers a retried plan does not pay for twice (LLM-7).

A15 checkpoints a plan at two stage boundaries: the finished story (before
blocking) and the whole planner output (before the rows). Between and before
them the plan is still all-or-nothing: a provider outage in the third
cinematographer batch re-runs blocking and the first two batches on retry, and
a failure anywhere in the writers' room re-runs the treatment and the writer —
the two longest calls in the job.

This memo is keyed by the REQUEST: a fingerprint over the plan's own
fingerprint (the job payload less the worker's own bookkeeping, plus the
backend), the stage, its full system prompt, its messages, its token budget and
its output constraint. The pipeline between calls is deterministic, so a retry
that gets the same answers back asks the same next question — and replays, for
free, exactly up to the call that failed, which it asks again. A request that
changed for any reason misses, which is the whole of the safety argument: an
answer is reused only for the question it answered.

Two rules keep a replay from repeating the failure it is recovering from:
  * an answer is SAVED only once the pipeline has moved past it — at the next
    stage call or at a checkpoint — so the answer that preceded a crash is
    asked again rather than replayed into the same crash;
  * a JSON stage's answer is kept only when it is readable: an unreadable
    batch degraded the first attempt and should get a fresh ask, not the same
    degradation back.

Entries live in the media store beside the A15 checkpoints (unregistered, so
`gc_sweep` collects them), one object each. A first attempt never looks one up
— there is nothing to find, and a miss is a network round trip — so the cost of
the memo on a plan that succeeds is one small write per stage call.
"""
import hashlib
import json
import threading


def entry_key(*parts):
    """SHA-256 over everything a stage answer depends on. Pure."""
    return hashlib.sha256(json.dumps(parts, sort_keys=True, ensure_ascii=False,
                                     default=str).encode("utf-8")).hexdigest()


class StageMemo:
    """One plan lineage's saved answers, behind injected storage.

    `put(key, obj)` / `get(key) -> obj` reach the store (the media store in
    production); `reuse` is whether this job may read — a retry whose pointer
    matched. `on_first_save()` runs once, before the first write, so the
    pointer reaches the job row that a retry will copy."""

    def __init__(self, prefix, *, put, get, reuse=False, log=print,
                 on_first_save=None):
        self.prefix, self.reuse = prefix, reuse
        self._put, self._get, self._log = put, get, log
        self._on_first_save = on_first_save
        self.pending, self.hits, self.saved = [], 0, 0
        # The planner runs independent stages at the same time (storyplan's
        # `parallel`), so `remember` and `commit` arrive from several threads.
        # Unguarded, two commits race on `pending` (one pops what the other
        # just checked was there) and `on_first_save` can run twice.
        self._lock = threading.RLock()

    def _path(self, key):
        return f"{self.prefix}/{key}.json"

    def lookup(self, key):
        """The saved answer to this exact request, or None."""
        if not self.reuse:
            return None
        try:
            obj = self._get(self._path(key))
        except Exception:  # noqa: BLE001 — a miss is a miss, however it arrives
            return None
        if isinstance(obj, dict) and obj.get("key") == key and isinstance(obj.get("text"), str):
            self.hits += 1
            return obj["text"]
        return None

    def remember(self, key, text):
        """Hold an answer until the pipeline has moved past it."""
        if isinstance(text, str) and text.strip():
            with self._lock:
                self.pending.append((key, text))

    def commit(self):
        """Save every held answer. Never raises: a memo that fails to write
        costs a retry some time, never the plan."""
        with self._lock:
            while self.pending:
                key, text = self.pending.pop(0)
                try:
                    if self._on_first_save and not self.saved:
                        self._on_first_save()
                    self._put(self._path(key), {"key": key, "text": text})
                    self.saved += 1
                except Exception as e:  # noqa: BLE001
                    self._log(f"stage memo: {key[:10]} not saved ({e})")
