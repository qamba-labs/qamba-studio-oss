"""How this worker runs the local model: window, residency, and what failed.

Three rules the Ollama branch of `llm.py` used to leave to the daemon, each of
which failed without saying so:

1. AN EXPLICIT CONTEXT WINDOW, AND OVERFLOW IS AN ERROR (LLM-3). No call set
   `num_ctx`, so the window was whatever Ollama's own default is for the card
   — it follows VRAM, from 4K on a small card to 256K on this one, and the
   reviewer measured what the top end costs: "these judges ship a 256K+
   default context and Ollama pre-allocates for it — 42GB of VRAM for a 4B
   model" (reviewer/vlm.py). And a prompt past the window is not refused: the
   front of it is dropped and the call answers 200, which on a planning stage
   is an answer to a question with its contract missing. So every call names
   one window (fixed per model, because changing it forces a reload), a prompt
   that cannot fit is refused BEFORE it is sent, and a reply whose prompt
   filled the window is refused after.

2. ONE LEASE ON THE CARD, AND THE MODEL LEAVES WHEN THE LEASE ENDS (LLM-2).
   On the pod the daemon runs with OLLAMA_KEEP_ALIVE=0, so every planning
   stage reloaded the 17.7GB model and lost its prefix cache; and the fallback
   hop onto the local model loaded it with no lease at all (see gpu_lease).
   Now a call takes the lease, keeps the model resident while the lease is
   held (`HELD_KEEP_ALIVE`), and evicts it when the OUTERMOST hold ends — the
   end of an Ollama job, or the end of one hop — before the render lane can
   take the card. In a process that shares no card (the desktop's planner
   child, scripts) none of this applies and the daemon's own rules stand.

3. SAY "OUT OF MEMORY" ONLY ON EVIDENCE (LLM-8). A daemon error is quoted,
   and called a memory failure only when its own words say so.

Stdlib + `requests` only, like everything the desktop bundles.
"""
import json
import os
import re
from contextlib import contextmanager

import requests

import gpu_lease


def _env(key, default):
    return (os.environ.get(key) or "").strip() or default


#: The window every local call asks for. 64K holds the biggest planning stage
#: measured here with room to answer: the cinematographer's system prompt is
#: ~12K tokens (persona, craft references, the vendor format guide, contract),
#: its user message is the story for eight scenes, and it may answer at 16K.
#: The KV cache for it is a few GB on the 96GB card, against the 256K default
#: this replaces. One value per process, because a model re-asked with a
#: different window is a model reloaded.
NUM_CTX = int(_env("OLLAMA_NUM_CTX", "65536"))

#: Tokens of the window a reply must leave free. A prompt that evaluated to
#: within this of the window has, for all practical purposes, filled it.
CTX_MARGIN = 256

#: A deliberately rough ruler: ~4 characters per token for English prose and
#: JSON. The pre-flight check refuses only prompts this ruler puts OVER the
#: whole window, so it errs toward sending a prompt that might just fit rather
#: than refusing one that would have.
CHARS_PER_TOKEN = 4.0

#: How long the model stays resident while this worker holds the lease. Long
#: enough to carry it across every stage of a plan (the prefix cache comes with
#: it); the eviction at release is what actually decides when it leaves.
HELD_KEEP_ALIVE = _env("OLLAMA_HELD_KEEP_ALIVE", "10m")


def options(extra=None):
    """The `options` every Ollama body carries."""
    return {"num_ctx": NUM_CTX, **(extra or {})}


def _text_of(msg):
    parts = [msg.get("content") if isinstance(msg.get("content"), str)
             else json.dumps(msg.get("content") or "", ensure_ascii=False)]
    for c in msg.get("tool_calls") or []:
        parts.append(json.dumps(c, ensure_ascii=False))
    return "".join(p or "" for p in parts)


def estimate_tokens(messages, tools=None):
    """Rough token count of a whole request. Pure."""
    chars = sum(len(_text_of(m)) for m in messages or [])
    if tools:
        chars += len(json.dumps(tools, ensure_ascii=False))
    return int(chars / CHARS_PER_TOKEN)


def preflight(messages, tools=None, num_ctx=None):
    """Why this request cannot fit the window, or None. Pure."""
    num_ctx = num_ctx or NUM_CTX
    est = estimate_tokens(messages, tools)
    if est > num_ctx:
        return (f"context window exceeded: this request is about {est:,} tokens "
                f"and the local model's window is {num_ctx:,} (OLLAMA_NUM_CTX). "
                f"Ollama would drop the front of the prompt and answer anyway, so "
                f"it was not sent")
    return None


def finish_of(done_reason):
    """Ollama's `done_reason` in the vocabulary the other backends report."""
    if not done_reason or done_reason == "stop":
        return "stop"
    return str(done_reason)


def postflight(prompt_eval_count, eval_count=0, done_reason=None, num_ctx=None):
    """Why this reply cannot be trusted, or None. Pure.

    `prompt_eval_count` is the part of the prompt the daemon evaluated, which
    UNDER-states the prompt when a cached prefix was reused — so this catches a
    prompt that certainly filled the window and never flags one that did not.
    The pre-flight estimate is the other half."""
    num_ctx = num_ctx or NUM_CTX
    tin = int(prompt_eval_count or 0)
    if tin >= num_ctx - CTX_MARGIN:
        return (f"context window exceeded: the prompt filled {tin:,} of the local "
                f"model's {num_ctx:,} tokens, so the daemon dropped part of it — "
                f"the answer is to a truncated question and was discarded")
    return None


def evict(model, url):
    """Unload `model` now. Never raises: an eviction that fails costs VRAM for
    the daemon's own idle window, never the job that is releasing it."""
    try:
        requests.post(f"{url}/api/generate", json={"model": model, "keep_alive": 0},
                      timeout=(5, 30))
    except Exception:  # noqa: BLE001
        pass


@contextmanager
def lease(model, url, cancel_check=None, on_wait=None):
    """Hold the card for one local-model call -> the `keep_alive` to send.

    Yields None where the process shares no card: the body then sends no
    `keep_alive`, which is exactly what it sent before, and nothing is evicted.
    """
    if not gpu_lease.shared():
        yield None
        return
    with gpu_lease.hold(cancel_check=cancel_check, on_wait=on_wait):
        gpu_lease.on_release(f"ollama:{model}", lambda: evict(model, url))
        yield HELD_KEEP_ALIVE


_MEMORY = re.compile(r"out of memory|\boom\b|requires more (?:system )?memory|"
                     r"cudaMalloc|failed to allocate|insufficient memory|"
                     r"unable to allocate", re.I)


def explain_status(status, body):
    """A daemon error, in words — memory named only when the daemon names it."""
    text = (body or "").strip()
    try:
        text = json.loads(text).get("error") or text
    except (ValueError, AttributeError):
        pass
    text = str(text)[:300]
    if _MEMORY.search(text):
        return f"ollama {status}: out of memory — {text}"
    return f"ollama {status}: {text}"
