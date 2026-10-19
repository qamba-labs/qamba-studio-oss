"""The card's one lease: who may put a model on the GPU right now.

`worker.py` has always held a process-wide semaphore around every gpu-lane
job and around every llm-lane job whose `model_id` names Ollama, so a 17.7GB
local model never loads beside an H3 render that already uses ~83 of 96GB.
That decision was made ONCE, at claim time, from the job row — and a job is
not the only way a local model gets loaded. `llm.complete()` walks a backend
chain, and the chain ends at `ollama-local` whenever the daemon answers: a
hosted plan whose provider 429s (out-of-credit included, which is transient
by design) falls forward onto the local model from a pool thread that never
took the semaphore. That load lands beside whatever the render lane is doing.

So the semaphore lives here, where the Ollama branch of `llm.py` can reach
it without importing `worker.py`, and it is taken per MODEL LOAD rather than
per job:

  * `hold()` is RE-ENTRANT PER THREAD. A job the claim already leased (an
    `ollama-local` plan, the local director chat) calls into the Ollama branch
    holding the lease; asking again must be a no-op, not a deadlock.
  * `on_release()` queues work for the moment the OUTERMOST hold on this
    thread ends — which is how the local model is evicted BEFORE the render
    lane can take the card, not whenever the daemon's idle timer fires.
  * `share()` marks a process whose GPU is shared with a concurrent render
    lane. Only `worker.py` calls it. The desktop's planner child and every
    script run one thing at a time, so there the lease stays out of the way
    and the Ollama calls keep the daemon's own residency rules.

Stdlib only: this module is bundled into the desktop's pipeline Python, where
a third-party import at module level fails at `import handlers`.
"""
import threading
import time
from contextlib import contextmanager

#: The one GPU. `worker.GPU_SEM` is this object.
SEM = threading.Semaphore(1)

_local = threading.local()
_shared = [False]


def share():
    """Declare that this process renders on the GPU the local LLM uses."""
    _shared[0] = True


def shared():
    return _shared[0]


def held():
    """Does THIS thread hold the lease?"""
    return getattr(_local, "depth", 0) > 0


def on_release(key, fn):
    """Run `fn` when the outermost hold on this thread ends.

    Deduplicated by `key`: an Ollama call per planning stage registers the
    same eviction every time, and it should run once. Returns False (and runs
    nothing) when this thread holds no lease — there is no release to hang it
    on, and silently running it now would evict a model mid-job."""
    if not held():
        return False
    _local.hooks.setdefault(key, fn)
    return True


@contextmanager
def hold(cancel_check=None, on_wait=None, poll_s=1.0):
    """Take the GPU for the duration of the block.

    Waits in `poll_s` slices so a cancel lands while a render is still
    running (an H3 block holds the card for minutes), and reports the wait
    through `on_wait(seconds)` so a job that is queued behind a render can
    say so instead of looking hung. Raises InterruptedError on a cancel.
    """
    depth = getattr(_local, "depth", 0)
    if depth:
        _local.depth = depth + 1
        try:
            yield
        finally:
            _local.depth -= 1
        return
    t0 = time.time()
    while not SEM.acquire(timeout=poll_s):
        if cancel_check and cancel_check():
            raise InterruptedError("canceled while waiting for the GPU")
        if on_wait:
            try:
                on_wait(time.time() - t0)
            except Exception:  # noqa: BLE001 — a progress note is not the job
                pass
    _local.depth = 1
    _local.hooks = {}
    try:
        yield
    finally:
        hooks, _local.hooks = _local.hooks, {}
        _local.depth = 0
        try:
            for fn in hooks.values():
                try:
                    fn()
                except Exception:  # noqa: BLE001 — a release hook never keeps the card
                    pass
        finally:
            SEM.release()
