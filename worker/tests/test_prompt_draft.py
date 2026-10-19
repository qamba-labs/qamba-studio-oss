"""The queued Director turn checks its copyable prompt like the browser does
(COSTU-20/28): worker/prompt_draft.py answers the shared golden cases that
director/promptDraft.test.mjs pins to the JS original."""
import json
from pathlib import Path

import pytest

import prompt_draft as PD

GOLDEN = json.loads((Path(__file__).resolve().parents[2] / "director" / "promptDraft.cases.json").read_text())


@pytest.mark.parametrize("case", GOLDEN["cases"], ids=[c["name"] for c in GOLDEN["cases"]])
def test_golden(case):
    assert PD.prompt_draft_issues(case["text"], case["source"], case["contract"]) == case["issues"]


SOURCE = "Write a video prompt and a duration note."
CONTRACT = {"family": "seedance-2", "exact": True, "words": 170}
VALID = "Shot 1: A courier splashes into the alley and says {Not this way.}\nDuration note: 15 seconds."
LONG = "word " * 205 + "\nDuration note: 15 seconds."


def test_one_correction_is_checked_again_and_a_second_miss_refuses():
    calls = []
    assert PD.finish_prompt_draft(LONG, SOURCE, CONTRACT, lambda r: calls.append(r) or VALID) == VALID
    assert len(calls) == 1
    calls.clear()
    with pytest.raises(PD.PromptDraftError, match="still failed"):
        PD.finish_prompt_draft(LONG, SOURCE, CONTRACT, lambda r: calls.append(r) or LONG)
    assert len(calls) == 1, "never a second automatic call"
    calls.clear()
    assert PD.finish_prompt_draft(VALID, SOURCE, CONTRACT, lambda r: calls.append(r)) == VALID
    assert calls == [], "a valid draft costs no call"


def test_a_rewrite_may_not_drop_a_reference_tag():
    with pytest.raises(PD.PromptDraftError, match="lost a reference tag"):
        PD.finish_prompt_draft("@Image1 " + LONG, SOURCE, CONTRACT, lambda r: VALID)


def test_no_contract_means_no_check():
    assert PD.prompt_draft_issues(LONG, SOURCE, None) == []


def test_the_pod_chat_task_runs_the_check_on_the_final_text():
    src = (Path(__file__).resolve().parents[1] / "llm.py").read_text()
    chat = src.split("\ndef chat(job):")[1].split("\ndef ")[0]
    assert "prompt_draft.finish_prompt_draft(" in chat
    assert chat.index("complete_with_tools(") < chat.index("prompt_draft.finish_prompt_draft(")
