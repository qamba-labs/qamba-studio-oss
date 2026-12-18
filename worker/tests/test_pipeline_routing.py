"""COSTU-60: the planner defaults to GPT-6 Luna, escalates ONCE to GPT-5.6 Luna
when a stage's answer is not readable JSON, and a fallback hop never carries
one provider's model id to another."""
import inspect
import os

import pytest

import llm

SRC = open(os.path.join(os.path.dirname(__file__), "..", "llm.py")).read()


def test_the_pipeline_default_is_gpt6_luna_and_the_escalation_gpt56_luna():
    assert '_env("PIPELINE_LLM_MODEL", "gpt-6-luna")' in SRC
    assert '_env("PIPELINE_ESCALATION_MODEL", "gpt-5.6-luna")' in SRC
    # both are priced, or the ledger books a plan at $0
    assert llm._price("gpt-6-luna") == (0.10, 0.50)
    assert llm._price("gpt-5.6-luna") == (0.20, 1.20)


def test_the_plan_stages_go_through_complete_stage():
    src = inspect.getsource(llm.plan_storyboard)
    ask = src[src.index("def ask("):src.index("# ---- stage 0")]
    assert "complete_stage(" in ask
    assert "for m in calls" in ask and "_tally(meta, stage_id, m)" in ask, (
        "an escalation costs BOTH calls — every one has to be booked")


# ---------------------------------------------------------------- hop_model --

@pytest.mark.parametrize("requested,backend,model,want", [
    ("openai-compat", "openai-compat", "gpt-6-luna", "gpt-6-luna"),
    ("openai-compat", "claude-api", "gpt-6-luna", None),      # the 404 this fixes
    ("openai-compat", "claude-oauth", "gpt-6-luna", None),
    ("openai-compat", "ollama-local", "gpt-6-luna", None),
    ("claude-api", "openai-compat", "claude-haiku-4-5", None),
    ("claude-oauth", "claude-api", "claude-opus-5", "claude-opus-5"),  # same provider
    ("openai-compat", "claude-api", None, None),
    # The plan's FIRST call, not a fallback: Claude was asked for GPT-6 Luna.
    ("claude-api", "claude-api", "gpt-6-luna", None),
    ("claude-oauth", "claude-oauth", "gpt-6-luna", None),
    ("openai-compat", "openai-compat", "claude-haiku-4-5", None),
    ("claude-api", "claude-api", "claude-opus-5", "claude-opus-5"),
])
def test_a_model_id_stays_with_its_provider(requested, backend, model, want):
    assert llm.hop_model(requested, backend, model) == want


def test_a_fallback_hop_sends_the_next_provider_no_foreign_model(monkeypatch):
    sent = []

    def once(system, messages, *, backend, model=None, **kw):
        sent.append((backend, model))
        if backend == "openai-compat":
            raise llm.LLMError("openai 429: rate limited")
        return "ok", {"backend": backend, "model": model or "claude-opus-5"}

    monkeypatch.setattr(llm, "backend_chain", lambda b, job=None: ["openai-compat", "claude-api"])
    monkeypatch.setattr(llm, "_complete_once", once)
    text, m = llm.complete("sys", [{"role": "user", "content": "x"}],
                           backend="openai-compat", model="gpt-6-luna")
    assert text == "ok"
    assert sent == [("openai-compat", "gpt-6-luna"), ("claude-api", None)]


# ----------------------------------------------------------- complete_stage --

def scripted(*answers):
    calls = []

    def fake(system, messages, *, backend, model=None, **kw):
        text, served_by = answers[len(calls)]
        calls.append({"backend": backend, "model": model})
        return text, {"backend": served_by, "model": model, "cost_usd": 0.01}
    return fake, calls


def test_an_unreadable_answer_is_rerun_once_on_the_escalation_model(monkeypatch):
    fake, calls = scripted(("Sure! Here is the plan: scenes...", "openai-compat"),
                           ('{"scenes": []}', "openai-compat"))
    monkeypatch.setattr(llm, "complete", fake)
    seen = []
    text, metas = llm.complete_stage("sys", [], backend="openai-compat", max_tokens=100,
                                     payload={}, on_escalate=lambda a, b: seen.append((a, b)))
    assert text == '{"scenes": []}'
    assert [c["model"] for c in calls] == [llm.DEFAULT_PIPELINE_MODEL, llm.ESCALATION_MODEL]
    assert calls[1]["backend"] == "openai-compat"
    assert len(metas) == 2 and metas[1]["escalated_from"] == llm.DEFAULT_PIPELINE_MODEL
    assert seen == [(llm.DEFAULT_PIPELINE_MODEL, llm.ESCALATION_MODEL)]


def test_a_readable_answer_costs_one_call(monkeypatch):
    fake, calls = scripted(('```json\n{"a": 1,}\n```', "openai-compat"))
    monkeypatch.setattr(llm, "complete", fake)
    text, metas = llm.complete_stage("sys", [], backend="openai-compat", max_tokens=9)
    assert len(calls) == 1 and len(metas) == 1


def test_an_answer_from_another_provider_is_not_escalated(monkeypatch):
    """A plan that fell back to the pod's Ollama is not an OpenAI failure."""
    fake, calls = scripted(("no json here", "ollama-local"))
    monkeypatch.setattr(llm, "complete", fake)
    text, metas = llm.complete_stage("sys", [], backend="openai-compat", max_tokens=9)
    assert text == "no json here" and len(calls) == 1


def test_an_empty_escalation_model_turns_it_off(monkeypatch):
    fake, calls = scripted(("prose", "openai-compat"))
    monkeypatch.setattr(llm, "complete", fake)
    llm.complete_stage("sys", [], backend="openai-compat", max_tokens=9,
                       payload={"escalation_model": ""})
    assert len(calls) == 1


def test_the_model_that_failed_is_never_its_own_escalation(monkeypatch):
    fake, calls = scripted(("prose", "openai-compat"))
    monkeypatch.setattr(llm, "complete", fake)
    llm.complete_stage("sys", [], backend="openai-compat", max_tokens=9,
                       payload={"llm_model": llm.ESCALATION_MODEL})
    assert len(calls) == 1


def test_a_caller_named_model_is_what_runs_first(monkeypatch):
    fake, calls = scripted(('{"x": 1}', "openai-compat"))
    monkeypatch.setattr(llm, "complete", fake)
    llm.complete_stage("sys", [], backend="openai-compat", max_tokens=9,
                       payload={"llm_model": "gpt-6-sol"})
    assert calls[0]["model"] == "gpt-6-sol"


def test_a_claude_stage_is_not_asked_for_gpt6_luna(monkeypatch):
    """The 404 in the plan modal: Anthropic was asked for `gpt-6-luna`."""
    fake, calls = scripted(('{"x": 1}', "claude-api"),
                           ('{"x": 1}', "claude-api"),
                           ('{"x": 1}', "claude-oauth"))
    monkeypatch.setattr(llm, "complete", fake)
    llm.complete_stage("sys", [], backend="claude-api", max_tokens=9, payload={})
    llm.complete_stage("sys", [], backend="claude-api", max_tokens=9,
                       payload={"llm_model": "gpt-6-luna"})
    llm.complete_stage("sys", [], backend="claude-oauth", max_tokens=9,
                       payload={"llm_model": "claude-opus-5"})
    assert [c["model"] for c in calls] == [None, None, "claude-opus-5"]


def test_the_first_hop_drops_a_foreign_model(monkeypatch):
    sent = []

    def once(system, messages, *, backend, model=None, **kw):
        sent.append((backend, model))
        return "ok", {"backend": backend, "model": model or "claude-opus-5-5"}

    monkeypatch.setattr(llm, "backend_chain", lambda b, job=None: [b])
    monkeypatch.setattr(llm, "_complete_once", once)
    llm.complete("sys", [{"role": "user", "content": "x"}],
                 backend="claude-api", model="gpt-6-luna")
    assert sent == [("claude-api", None)]
