"""The pod's twin of director/enhance_contract.js (A11), run over the SAME fixture
file as director/enhance_contract.test.mjs with the same expectations, plus the
pod's own flow in llm.enhance_prompt: check, one retry, the user's prompt back
with a warning when the retry fails too."""
import json
import pathlib

import pytest

import enhance_contract as EC
import llm

FIX = json.loads((pathlib.Path(__file__).resolve().parents[2] / "director" / "__fixtures__"
                  / "enhance_contract.json").read_text(encoding="utf-8"))


def _opts(o):
    return {"mode": o.get("mode"), "alignment": o.get("alignment"), "writing": o.get("writing"),
            "duration_ms": o.get("duration_ms")}


@pytest.mark.parametrize("case", FIX["cases"], ids=[c["name"] for c in FIX["cases"]])
def test_fixture_case(case):
    repaired = EC.repair_h3_rewrite(case["input"], case["output"], **_opts(case["opts"]))
    assert repaired == case.get("repaired", case["output"])
    assert EC.check_h3_rewrite(case["input"], repaired, **_opts(case["opts"])) == case["problems"]


def test_fixture_lines_and_silence():
    for ln in FIX["lines"]:
        assert EC.source_lines(ln["input"]) == ln["lines"], ln["input"]
        assert EC.asks_for_silence(ln["input"]) == ln["silent"], ln["input"]


def test_fixture_script_too_long():
    for t in FIX["too_long"]:
        assert EC.script_too_long(t["input"], t["duration_ms"]) == t["warning"], t["input"]


def test_the_notes_read_the_same_in_both_languages():
    assert EC.retry_note(["a", "b"]) == ("\n\nYour previous answer was rejected: a; b. "
                                         "Return the complete prompt again, following the OUTPUT CONTRACT exactly.")
    assert EC.fallback_warning(["a", "b", "c", "d"]) == \
        "The rewrite failed its checks (a; b; c; +1 more); your prompt is unchanged."
    assert EC.fallback_warning(["a"]) == "The rewrite failed its checks (a); your prompt is unchanged."


# --------------------------------------------------------------- the pod flow ---
GOOD = FIX["cases"][0]
PARAPHRASED = next(c for c in FIX["cases"] if c["name"] == "a paraphrased line is rejected")


@pytest.fixture
def pod(monkeypatch):
    calls, patches = [], []
    answers = []
    monkeypatch.setattr(llm, "pick_backend", lambda job, p: "ollama-local")

    def complete(system, messages, **kw):
        calls.append(system)
        return answers.pop(0), {"tokens_out": 10}
    monkeypatch.setattr(llm, "complete", complete)
    monkeypatch.setattr(llm.sb, "job_patch", lambda jid, patch: patches.append(patch))
    monkeypatch.setattr(llm.sb, "job_done", lambda jid: None)
    monkeypatch.setattr(llm.sb, "cancel_requested", lambda jid: False)
    return calls, patches, answers


def _job(prompt, check=True, duration_ms=12000):
    p = {"task": "enhance_prompt", "prompt": prompt, "kind": "video", "system": "SYS"}
    if check:
        p["check"] = {"mode": "t2v", "alignment": None, "writing": "faithful", "duration_ms": duration_ms}
    return {"id": "j1", "payload": p}


def test_a_good_answer_is_used_as_is(pod):
    calls, patches, answers = pod
    answers.append(GOOD["output"])
    llm.enhance_prompt(_job(GOOD["input"]))
    assert len(calls) == 1
    assert patches[-1]["payload"]["result"]["prompt"] == GOOD["output"]
    assert "warning" not in patches[-1]["payload"]["result"]


def test_a_failed_answer_is_retried_once_with_the_problems_named(pod):
    calls, patches, answers = pod
    answers += [PARAPHRASED["output"], GOOD["output"]]
    llm.enhance_prompt(_job(GOOD["input"]))
    assert len(calls) == 2
    assert calls[1].startswith("SYS\n\nYour previous answer was rejected: a line is missing or reworded")
    assert patches[-1]["payload"]["result"]["prompt"] == GOOD["output"]


def test_two_failures_return_the_users_own_prompt_with_a_warning(pod):
    calls, patches, answers = pod
    answers += [PARAPHRASED["output"], PARAPHRASED["output"]]
    llm.enhance_prompt(_job(GOOD["input"]))
    assert len(calls) == 2
    result = patches[-1]["payload"]["result"]
    assert result["prompt"] == GOOD["input"]
    assert result["warning"].startswith("The rewrite failed its checks (a line is missing or reworded")


def test_lines_that_cannot_fit_are_refused_before_any_model_is_asked(pod):
    calls, patches, answers = pod
    llm.enhance_prompt(_job(GOOD["input"], duration_ms=6000))
    assert calls == []
    result = patches[-1]["payload"]["result"]
    assert result["prompt"] == GOOD["input"]
    assert result["warning"] == "These lines need about 9.9 s; the clip is 6.0 s."


def test_a_rewrite_the_browser_did_not_ask_to_check_is_unchanged_behaviour(pod):
    calls, patches, answers = pod
    answers.append(PARAPHRASED["output"])
    llm.enhance_prompt(_job(GOOD["input"], check=False))
    assert len(calls) == 1
    assert patches[-1]["payload"]["result"]["prompt"] == PARAPHRASED["output"]
