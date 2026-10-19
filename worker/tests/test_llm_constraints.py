"""What the provider bodies carry for a planning stage, and what comes back.

LLM-1: the output constraint reaches each provider in its own words, and a 400
on it degrades inside the call rather than ending the plan. LLM-5: every
backend reports how its answer ended, and a truncated stage is re-asked with
more room on the same model before anything is escalated.
"""
import json

import pytest

import stage_schemas as T
import storyplan


class _Resp:
    def __init__(self, lines=(), status=200, text=""):
        self.status_code, self.text, self._lines = status, text, list(lines)

    def iter_lines(self, decode_unicode=False):
        return iter(self._lines)

    def close(self):
        pass


def _sse(*events):
    return [b"data: " + json.dumps(e).encode() for e in events] + [b"data: [DONE]"]


@pytest.fixture
def llm(monkeypatch):
    import llm as mod
    monkeypatch.setattr(mod, "_key", lambda *a, **k: "k")
    monkeypatch.setattr(mod, "_oauth", lambda *a, **k: None)
    return mod


def _script(monkeypatch, llm, replies):
    sent, it = [], iter(replies)

    def post(url, *, headers, body, **kw):
        sent.append(json.loads(json.dumps(body)))
        return next(it)

    monkeypatch.setattr(llm, "_post_retrying", post)
    return sent


def _openai_reply(text, finish="stop"):
    return _Resp(_sse({"choices": [{"delta": {"content": text}}]},
                      {"choices": [{"delta": {}, "finish_reason": finish}]},
                      {"choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 7,
                                                "completion_tokens_details":
                                                    {"reasoning_tokens": 4}}}))


def _claude_reply(text, stop="end_turn"):
    return _Resp(_sse({"type": "message_start", "message": {"usage": {"input_tokens": 3}}},
                      {"type": "content_block_delta", "delta": {"type": "text_delta", "text": text}},
                      {"type": "message_delta", "delta": {"stop_reason": stop},
                       "usage": {"output_tokens": 9}}))


VOICE = T.for_stage("voice", storyplan.VOICE_CONTRACT)
WRITER = T.for_stage("writer", storyplan.WRITER_CONTRACT)


def test_openai_gets_strict_json_schema_and_reports_how_it_ended(monkeypatch, llm):
    sent = _script(monkeypatch, llm, [_openai_reply('{"scenes": []}')])
    text, meta = llm.complete("s", [{"role": "user", "content": "u"}], backend="openai-compat",
                              model="gpt-6-luna", constraint=VOICE, effort="low")
    rf = sent[0]["response_format"]
    assert rf["type"] == "json_schema" and rf["json_schema"]["schema"] == VOICE["schema"]
    assert sent[0]["reasoning_effort"] == "low"
    assert meta["constraint"] == "schema" and meta["finish"] == "stop"
    assert meta["truncated"] is False and meta["reasoning_tokens"] == 4


def test_a_compatible_endpoint_gets_the_syntax_only_mode_and_no_effort(monkeypatch, llm):
    monkeypatch.setattr(llm, "OPENAI_BASE", "http://localhost:8000/v1")
    monkeypatch.delenv("QAMBA_OPENAI_STRUCTURED", raising=False)
    sent = _script(monkeypatch, llm, [_openai_reply("{}")])
    llm.complete("s", [{"role": "user", "content": "u"}], backend="openai-compat",
                 model="gpt-6-luna", constraint=VOICE, effort="high")
    assert sent[0]["response_format"] == {"type": "json_object"}
    assert "reasoning_effort" not in sent[0]


def test_a_rejected_constraint_degrades_inside_the_call_not_through_the_chain(monkeypatch, llm):
    sent = _script(monkeypatch, llm, [_Resp(status=400, text="response_format unsupported"),
                                      _openai_reply("{}")])
    text, meta = llm.complete("s", [{"role": "user", "content": "u"}], backend="openai-compat",
                              model="gpt-6-luna", constraint=WRITER, effort="low")
    assert "response_format" in sent[0] and "response_format" not in sent[1]
    assert "reasoning_effort" not in sent[1]
    assert text == "{}" and "constraint" not in meta
    assert "rejected" in meta["constraint_dropped"]


def test_claude_gets_output_config_room_to_think_and_says_when_the_cap_ended_it(monkeypatch, llm):
    sent = _script(monkeypatch, llm, [_claude_reply('{"scenes": [', stop="max_tokens")])
    text, meta = llm.complete("s", [{"role": "user", "content": "u"}], backend="claude-api",
                              model="claude-opus-5", max_tokens=1000,
                              constraint=VOICE, effort="medium")
    body = sent[0]
    assert body["output_config"]["format"]["schema"] == VOICE["schema"]
    assert body["output_config"]["effort"] == "medium"
    assert "tool_choice" not in body                       # never a forced tool (LLM-6)
    assert body["max_tokens"] == 1000 + llm.ANTHROPIC_REASONING_ALLOWANCE
    assert meta["finish"] == "length" and meta["truncated"] is True


def test_claude_json_level_stage_sends_no_format_there_is_no_syntax_only_mode(monkeypatch, llm):
    sent = _script(monkeypatch, llm, [_claude_reply("{}")])
    llm.complete("s", [{"role": "user", "content": "u"}], backend="claude-api",
                 model="claude-opus-5", constraint=WRITER)
    assert "output_config" not in sent[0]


def test_a_truncated_stage_gets_more_room_on_the_same_model_before_any_escalation(monkeypatch, llm):
    sent = _script(monkeypatch, llm, [_claude_reply('{"scenes": [', stop="max_tokens"),
                                      _claude_reply('{"scenes": []}')])
    monkeypatch.setattr(llm, "escalation_for", lambda *a, **k: pytest.fail("escalated"))
    text, calls = llm.complete_stage("s", [{"role": "user", "content": "u"}],
                                     backend="claude-api", max_tokens=4000,
                                     payload={"llm_model": "claude-opus-5"}, constraint=VOICE)
    assert text == '{"scenes": []}' and len(calls) == 2
    assert calls[1]["retried_for"] == "truncation"
    assert sent[1]["max_tokens"] == 8000 + llm.ANTHROPIC_REASONING_ALLOWANCE
    assert sent[1]["model"] == "claude-opus-5"


def test_no_room_retry_where_our_cap_is_not_what_ended_it(llm):
    assert llm.more_room({"truncated": True, "backend": "openai-compat"}, 4000) is None
    assert llm.more_room({"truncated": True, "backend": "ollama-local"}, 4000) is None
    assert llm.more_room({"truncated": False, "backend": "claude-api"}, 4000) is None
    assert llm.more_room({"truncated": True, "backend": "claude-api"}, 60000) == 64000
    assert llm.more_room({"truncated": True, "backend": "claude-api"}, 64000) is None


def test_the_local_model_gets_a_grammar_and_a_json_stage_never_gets_its_reasoning(monkeypatch, llm):
    lines = [json.dumps({"message": {"thinking": '{"half": '}}).encode(),
             json.dumps({"done": True, "prompt_eval_count": 5, "eval_count": 2,
                         "done_reason": "stop"}).encode()]
    sent = _script(monkeypatch, llm, [_Resp(lines), _Resp(lines)])
    text, meta = llm.complete("s", [{"role": "user", "content": "u"}], backend="ollama-local",
                              constraint=VOICE)
    assert sent[0]["format"] == VOICE["schema"] and sent[0]["think"] is False
    assert text == "" and meta["constraint"] == "schema"
    prose, _ = llm.complete("s", [{"role": "user", "content": "u"}], backend="ollama-local")
    assert prose == '{"half": ' and "format" not in sent[1]


def test_stage_effort_is_empty_by_default_and_settable_per_plan(monkeypatch, llm):
    monkeypatch.delenv("PLANNER_STAGE_EFFORT", raising=False)
    assert llm.stage_effort("writer") is None
    assert llm.stage_effort("blocking", {"stage_effort": {"blocking": "low"}}) == "low"
    assert llm.stage_effort("blocking", {"stage_effort": {"blocking": "max"}}) is None
    monkeypatch.setenv("PLANNER_STAGE_EFFORT", '{"editor": "high"}')
    assert llm.stage_effort("editor") == "high"
