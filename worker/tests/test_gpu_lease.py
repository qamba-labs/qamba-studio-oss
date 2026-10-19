"""The GPU lease and the local model's runtime rules (LLM-2, LLM-3, LLM-8).

The failure these pin is a 17.7GB model loading beside an H3 render that
already uses ~83 of 96GB — reached through the fallback hop, which took no
lease — and a local call that silently answered a truncated prompt.
"""
import json
import threading
import time

import pytest

import gpu_lease
import ollama_runtime as OR


# ------------------------------------------------------------------ lease ---
def test_the_lease_is_reentrant_and_releases_its_hooks_once_at_the_outermost_end():
    ran = []
    with gpu_lease.hold():
        assert gpu_lease.held()
        with gpu_lease.hold():                     # a job the claim leased, calling in
            assert gpu_lease.on_release("m", lambda: ran.append("evict"))
            assert gpu_lease.on_release("m", lambda: ran.append("twice"))  # deduped
        assert ran == []                           # an inner exit releases nothing
    assert ran == ["evict"] and not gpu_lease.held()
    assert gpu_lease.SEM.acquire(blocking=False)   # and the card is free again
    gpu_lease.SEM.release()


def test_a_second_thread_waits_and_the_eviction_runs_before_it_gets_the_card():
    order, started = [], threading.Event()

    def render():
        with gpu_lease.hold():
            gpu_lease.on_release("m", lambda: order.append("evicted"))
            started.set()
            time.sleep(0.3)
            order.append("render done")

    t = threading.Thread(target=render)
    t.start()
    started.wait(2)
    waits = []
    with gpu_lease.hold(on_wait=waits.append, poll_s=0.05):
        order.append("llm got the card")
    t.join()
    assert order == ["render done", "evicted", "llm got the card"]
    assert waits, "a wait behind a render is reported, not silent"


def test_a_cancel_lands_while_waiting_for_the_card():
    started, release = threading.Event(), threading.Event()

    def holder():
        with gpu_lease.hold():
            started.set()
            release.wait(5)

    t = threading.Thread(target=holder)
    t.start()
    started.wait(2)
    with pytest.raises(InterruptedError):
        with gpu_lease.hold(cancel_check=lambda: True, poll_s=0.05):
            pass
    release.set()
    t.join()


def test_a_release_hook_that_raises_still_frees_the_card():
    with gpu_lease.hold():
        gpu_lease.on_release("bad", lambda: 1 / 0)
    assert gpu_lease.SEM.acquire(blocking=False)
    gpu_lease.SEM.release()
    assert gpu_lease.on_release("late", lambda: None) is False   # no hold, no hook


# --------------------------------------------------------- the local model ---
class _Stream:
    status_code, text = 200, ""

    def __init__(self, done):
        self._lines = [json.dumps({"message": {"content": '{"ok": 1}'}}).encode(),
                       json.dumps({"done": True, **done}).encode()]

    def iter_lines(self, decode_unicode=False):
        return iter(self._lines)

    def close(self):
        pass


@pytest.fixture
def ollama(monkeypatch):
    import llm
    calls = []

    def post(url, headers=None, data=None, json=None, stream=None, timeout=None):
        body = json if json is not None else __import__("json").loads(data)
        calls.append((url.rsplit("/", 2)[-2] + "/" + url.rsplit("/", 1)[-1], body))
        return _Stream({"prompt_eval_count": 12, "eval_count": 3, "done_reason": "stop"})

    monkeypatch.setattr(llm.requests, "post", post)
    monkeypatch.setattr(OR.requests, "post", post)
    return llm, calls


def _chat(llm, **kw):
    return llm.complete("sys", [{"role": "user", "content": "hi"}],
                        backend="ollama-local", **kw)


def test_every_local_call_names_its_window_and_sends_no_residency_where_nothing_shares_the_card(ollama):
    llm, calls = ollama
    text, meta = _chat(llm)
    ((ep, body),) = calls                     # one chat, no eviction
    assert ep == "api/chat" and body["options"]["num_ctx"] == OR.NUM_CTX
    assert "keep_alive" not in body            # the daemon's own rules stand
    assert meta["finish"] == "stop" and meta["truncated"] is False


def test_on_the_pod_the_model_stays_for_the_job_and_leaves_before_the_card_is_released(ollama):
    llm, calls = ollama
    gpu_lease.share()
    with gpu_lease.hold():                     # run_job's hold on an ollama-local job
        _chat(llm)
        _chat(llm)
        assert [c[0] for c in calls] == ["api/chat", "api/chat"]
        assert all(b["keep_alive"] == OR.HELD_KEEP_ALIVE for _, b in calls)
    assert [c[0] for c in calls] == ["api/chat", "api/chat", "api/generate"]
    assert calls[-1][1] == {"model": llm.OLLAMA_MODEL, "keep_alive": 0}


def test_the_fallback_hop_takes_the_card_itself_and_evicts_when_its_call_ends(ollama):
    llm, calls = ollama
    gpu_lease.share()
    assert not gpu_lease.held()                # a hosted plan's pool thread
    _chat(llm)
    assert [c[0] for c in calls] == ["api/chat", "api/generate"]
    assert not gpu_lease.held()


def test_a_request_past_the_window_is_refused_before_it_is_sent(ollama, monkeypatch):
    llm, calls = ollama
    monkeypatch.setattr(OR, "NUM_CTX", 1000)
    with pytest.raises(llm.LLMError, match="context window exceeded"):
        llm.complete("s" * 8000, [{"role": "user", "content": "hi"}], backend="ollama-local")
    assert calls == []


def test_a_prompt_that_filled_the_window_is_an_error_not_an_answer():
    assert OR.postflight(65536 - 10, 5) and "context window exceeded" in OR.postflight(65536 - 10)
    assert OR.postflight(1200, 800) is None
    assert OR.finish_of("length") == "length" and OR.finish_of(None) == "stop"


def test_out_of_memory_is_said_only_when_the_daemon_says_it():
    assert "out of memory" in OR.explain_status(
        500, '{"error":"model requires more system memory (21 GiB) than is available (9 GiB)"}')
    plain = OR.explain_status(500, '{"error":"llama runner process has terminated: exit status 2"}')
    assert "memory" not in plain and plain.startswith("ollama 500")
