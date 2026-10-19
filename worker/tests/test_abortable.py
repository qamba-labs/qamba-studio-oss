"""A cancel lands before the first byte (LLM-9).

Against a real socket, because the thing under test is a blocked read: a
server that accepts the request and then says nothing — the local model's
tool turn during generation, a hosted reasoning model during its think. The
server also records when its client goes away, which is the half that stops
the daemon generating for nobody.
"""
import socket
import socketserver
import threading
import time

import pytest

import abortable


class _Silent(socketserver.BaseRequestHandler):
    """Reads the request, sends nothing, and notes when the client hangs up."""
    gone = None

    def handle(self):
        self.request.settimeout(10)
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.request.recv(4096)
            if not chunk:
                break
            buf += chunk
        if self.server.first_line is not None:     # stream one line, then stall
            self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\n"
                                 b"Transfer-Encoding: chunked\r\n\r\n")
            line = self.server.first_line + b"\n"
            self.request.sendall(b"%x\r\n%s\r\n" % (len(line), line))
        try:
            while self.request.recv(1):
                pass
        except (socket.timeout, OSError):
            return
        self.server.gone.set()


@pytest.fixture
def silent():
    def make(first_line=None):
        srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _Silent)
        srv.daemon_threads = True
        srv.gone, srv.first_line = threading.Event(), first_line
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        servers.append(srv)
        return srv, f"http://127.0.0.1:{srv.server_address[1]}"
    servers = []
    yield make
    for s in servers:
        s.shutdown()
        s.server_close()


def _cancel_after(seconds):
    t0 = time.time()
    return lambda: time.time() - t0 > seconds


def test_a_cancel_interrupts_a_request_that_has_not_answered_yet(silent):
    srv, url = silent()
    sess = abortable.AbortableSession()
    t0 = time.time()
    with pytest.raises(InterruptedError):
        abortable.run(lambda: abortable.poster().post(url + "/api/chat", data=b"{}",
                                                      timeout=(5, 60)),
                      _cancel_after(0.3), session=sess)
    assert time.time() - t0 < 2, "the cancel waited for the read instead of ending it"
    assert srv.gone.wait(3), "the socket was abandoned, not shut: the server never saw it go"


def test_a_cancel_interrupts_a_stream_that_stalls_after_its_first_line(silent):
    srv, url = silent(first_line=b'{"message": {"content": "hi"}}')
    sess = abortable.AbortableSession()
    r = sess.post(url + "/api/chat", data=b"{}", stream=True, timeout=(5, 60))
    got = []
    with pytest.raises(InterruptedError):
        for line in abortable.iterate(r.iter_lines(), _cancel_after(0.4), sess.abort):
            got.append(line)
    assert got == [b'{"message": {"content": "hi"}}']
    assert srv.gone.wait(3)


def test_the_local_tool_turn_is_cancelled_mid_generation_end_to_end(silent, monkeypatch):
    import llm
    srv, url = silent()
    monkeypatch.setattr(llm, "OLLAMA_URL", url)
    t0 = time.time()
    with pytest.raises(InterruptedError):
        llm._ollama_turn("sys", [{"role": "user", "content": "hi"}], None,
                         cancel_check=lambda: time.time() - t0 > 0.3)
    assert time.time() - t0 < 4
    assert srv.gone.wait(3), "the daemon would still be generating for a canceled job"


def test_with_no_cancel_check_nothing_is_threaded():
    assert abortable.run(lambda: threading.current_thread().name) == \
        threading.current_thread().name
    assert list(abortable.iterate(iter([1, 2]))) == [1, 2]


def test_an_error_on_the_reader_thread_reaches_the_caller():
    def boom():
        raise ValueError("bad frame")
    with pytest.raises(ValueError, match="bad frame"):
        abortable.run(boom, lambda: False)

    def gen():
        yield 1
        raise ValueError("torn stream")
    with pytest.raises(ValueError, match="torn stream"):
        list(abortable.iterate(gen(), lambda: False))
