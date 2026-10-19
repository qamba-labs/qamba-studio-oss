"""Network reads a cancel can interrupt (LLM-9).

A cancel on an LLM job was checked between retries and once per streamed
event, and neither check can fire while a read is BLOCKED: before the first
byte of a reply. That wait is long exactly where cancelling matters — the
local model's non-streaming tool turn sends nothing until it has finished
generating (the timeout is 1800s), a streamed local call sends nothing through
model load and prefill, and a hosted reasoning model can think for minutes
before its first token. The job read "canceled" and kept the GPU busy.

The fix is two parts, both small:
  * the blocking call runs on a reader thread while this thread polls the
    cancel check (`run`, `iterate`);
  * on a cancel, the SOCKET is shut down (`AbortableSession.abort`), which is
    what actually unblocks a read in progress — and what tells the daemon
    its client has gone, so it stops generating instead of finishing a reply
    nobody will read. Abandoning the thread alone would leave the local model
    working on the card after the job released its lease.

`AbortableSession` records every connection its pools open, so it can reach a
socket before the response headers exist. Stdlib + `requests` only.
"""
import queue
import socket
import threading

import requests
from requests.adapters import HTTPAdapter

POLL_S = 0.25


def _recording(base, sink):
    def _new_conn(self):
        conn = base._new_conn(self)
        sink.append(conn)
        return conn
    return type(f"Recording{base.__name__}", (base,), {"_new_conn": _new_conn})


class _RecordingAdapter(HTTPAdapter):
    def __init__(self, sink, **kw):
        self._sink = sink            # set before super(): it calls init_poolmanager
        super().__init__(**kw)

    def init_poolmanager(self, *args, **kwargs):
        # urllib3 is requests' own dependency, imported here rather than at
        # module level so the desktop bundle's import guard (requests only)
        # holds without an exception for it.
        from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
        super().init_poolmanager(*args, **kwargs)
        self.poolmanager.pool_classes_by_scheme = {
            "http": _recording(HTTPConnectionPool, self._sink),
            "https": _recording(HTTPSConnectionPool, self._sink),
        }


class AbortableSession(requests.Session):
    """A Session whose every socket can be shut down from another thread."""

    def __init__(self):
        super().__init__()
        self._conns = []
        self.aborted = False
        adapter = _RecordingAdapter(self._conns)
        self.mount("http://", adapter)
        self.mount("https://", adapter)

    def abort(self):
        """Shut down every socket this session opened. Never raises."""
        self.aborted = True
        for conn in list(self._conns):
            sock = getattr(conn, "sock", None)
            if sock is None:
                continue
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except (OSError, AttributeError, ValueError):
                pass


_current = threading.local()


def poster():
    """What a POST should go through on this thread: the session `run`
    installed for it, or plain `requests`. Ambient rather than a parameter so
    `llm._post_retrying` keeps its signature — every test that stubs it, and
    every test that stubs `requests.post`, reaches exactly what it did."""
    return getattr(_current, "session", None) or requests


def run(fn, cancel_check=None, session=None, on_cancel=None, poll_s=POLL_S):
    """`fn()`, with `cancel_check` polled while it blocks.

    `session` becomes this call's `poster()` on the reader thread, so a cancel
    can shut the socket of a request that has not answered yet. On a cancel:
    `on_cancel()` (default: `session.abort()`), then InterruptedError. With no
    cancel check there is nothing to poll: `fn` runs on this thread, through
    plain `requests`."""
    if cancel_check is None:
        return fn()
    on_cancel = on_cancel or (session.abort if session is not None else None)
    box, done = {}, threading.Event()

    def work():
        _current.session = session
        try:
            box["value"] = fn()
        except BaseException as e:  # noqa: BLE001 — handed back to the caller
            box["error"] = e
        finally:
            done.set()

    threading.Thread(target=work, name="llm-read", daemon=True).start()
    while not done.wait(poll_s):
        if cancel_check():
            if on_cancel:
                on_cancel()
            raise InterruptedError("llm canceled")
    if "error" in box:
        raise box["error"]
    return box["value"]


def iterate(it, cancel_check=None, on_cancel=None, poll_s=POLL_S, buffer=64):
    """Yield from `it`, pulled on a reader thread, with `cancel_check` polled
    whenever nothing has arrived for `poll_s`."""
    if cancel_check is None:
        yield from it
        return
    q, stop = queue.Queue(maxsize=buffer), threading.Event()

    def put(item):
        while not stop.is_set():
            try:
                q.put(item, timeout=poll_s)
                return True
            except queue.Full:
                continue
        return False

    def pump():
        try:
            for x in it:
                if not put(("item", x)):
                    return
            put(("end", None))
        except BaseException as e:  # noqa: BLE001 — handed back to the caller
            put(("error", e))

    threading.Thread(target=pump, name="llm-stream", daemon=True).start()
    try:
        while True:
            try:
                kind, val = q.get(timeout=poll_s)
            except queue.Empty:
                if cancel_check():
                    if on_cancel:
                        on_cancel()
                    raise InterruptedError("llm canceled")
                continue
            if kind == "item":
                yield val
            elif kind == "end":
                return
            else:
                raise val
    finally:
        stop.set()
