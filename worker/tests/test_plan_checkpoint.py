"""A15: a retried plan resumes from its checkpoint instead of re-running the
writer's room.

Two checkpoints — the finished story (before blocking) and the whole planner
output (before the rows are written) — each a JSON object in the media store,
pointed at from the job payload that retryJob copies.
"""
import json

import llm
import storyplan as sp
from test_storyplan import _cine_json, _writer_json


class Store:
    def __init__(self):
        self.objects, self.patches = {}, []

    def put(self, local, key, content_type="video/mp4", ai=None):
        self.objects[key] = open(local, encoding="utf-8").read()
        return key

    def get(self, key, dest, **kw):
        if key not in self.objects:
            raise RuntimeError("404")
        open(dest, "w", encoding="utf-8").write(self.objects[key])
        return dest


def _wire(monkeypatch):
    import media
    st = Store()
    monkeypatch.setattr(media, "b2_put", st.put)
    monkeypatch.setattr(media, "b2_get", st.get)
    monkeypatch.setattr(llm.sb, "job_patch", lambda jid, patch: st.patches.append((jid, patch)))
    return st


def test_the_fingerprint_is_the_request():
    a = llm.plan_fingerprint({"brief": {"logline": "x"}, "tier": 2}, "openai-compat")
    assert a == llm.plan_fingerprint({"tier": 2, "brief": {"logline": "x"}}, "openai-compat")
    assert a != llm.plan_fingerprint({"brief": {"logline": "y"}, "tier": 2}, "openai-compat")
    assert a != llm.plan_fingerprint({"brief": {"logline": "x"}, "tier": 2}, "claude-oauth")


def test_a_checkpoint_round_trips_and_rides_the_payload(monkeypatch):
    st = _wire(monkeypatch)
    payload = {"brief": {"logline": "x"}}
    key = llm.save_plan_checkpoint("J1", payload, "story", "fp1", {"story": {"title": "T"},
                                                                   "editor_notes": []})
    assert key == "plans/checkpoints/J1/story.json"
    assert payload["checkpoint"] == {"fingerprint": "fp1", "stage": "story", "key": key}
    assert st.patches[-1] == ("J1", {"payload": payload})
    stage, obj = llm.load_plan_checkpoint(payload["checkpoint"], "fp1")
    assert stage == "story" and obj["story"]["title"] == "T"


def test_another_plan_s_checkpoint_is_not_resumed(monkeypatch):
    _wire(monkeypatch)
    payload = {}
    llm.save_plan_checkpoint("J1", payload, "planned", "fp1", {"story": {"title": "T"}})
    assert llm.load_plan_checkpoint(payload["checkpoint"], "fp2") is None


def test_a_lost_or_foreign_checkpoint_plans_from_scratch(monkeypatch):
    st = _wire(monkeypatch)
    assert llm.load_plan_checkpoint({"fingerprint": "fp", "stage": "story",
                                     "key": "plans/checkpoints/gone.json"}, "fp") is None
    st.objects["k"] = json.dumps({"not": "a plan"})
    assert llm.load_plan_checkpoint({"fingerprint": "fp", "stage": "story", "key": "k"}, "fp") is None
    assert llm.load_plan_checkpoint({"fingerprint": "fp", "stage": "cinematographer",
                                     "key": "k"}, "fp") is None
    assert llm.load_plan_checkpoint(None, "fp") is None


def _ask(calls):
    def ask(stage, contract, messages, max_tokens):
        calls.append(stage)
        if stage == "writer" and calls.count("writer") == 1:
            return _writer_json()
        if stage == "writer":
            return json.dumps({"characters": [
                {"name": "Mara", "role": "supporting", "identity_line": "red coat",
                 "voice": "a bright voice"}]})
        if stage == "editor":
            return json.dumps({"notes": [], "revised": json.loads(_writer_json())})
        if stage == "cinematographer":
            return _cine_json(2)
        return "{}"
    return ask


def test_the_story_is_checkpointed_after_the_writing_and_before_the_shooting():
    calls, saved = [], []

    def checkpoint(stage, obj):
        saved.append((stage, len(calls), json.loads(json.dumps(obj))))
    sp.run_pipeline(brief_json="{}", treatment="", ask=_ask(calls), note=lambda s: None,
                    target_ms=12000, checkpoint=checkpoint)
    assert [s[0] for s in saved] == ["story"]
    at = saved[0][1]
    assert "writer" in calls[:at] and "editor" in calls[:at]
    assert "blocking" not in calls[:at] and "cinematographer" not in calls[:at]
    assert {c["name"] for c in saved[0][2]["story"]["characters"]} >= {"Leon", "Mara"}


def test_a_resumed_story_skips_every_writing_stage():
    calls, saved, notes = [], [], []
    story = json.loads(_writer_json())
    story["characters"].append({"name": "Mara", "role": "supporting",
                                "identity_line": "red coat", "voice": "a bright voice"})
    _, shots, _ = sp.run_pipeline(
        brief_json="{}", treatment="", ask=_ask(calls), note=notes.append,
        target_ms=12000, story=story, keep_dialogue=True, resumed=True,
        checkpoint=lambda *a: saved.append(a))
    assert not {"writer", "editor", "voice", "character", "punchup"} & set(calls)
    assert "cinematographer" in calls and shots["BAR"]
    assert saved == []                                  # a resumed run does not re-save the story
    assert notes[0] == "Resuming from the plan's story checkpoint"


def test_a_checkpoint_that_fails_never_costs_the_plan():
    calls, notes = [], []

    def boom(stage, obj):
        raise RuntimeError("bucket down")
    _, shots, _ = sp.run_pipeline(brief_json="{}", treatment="", ask=_ask(calls),
                                  note=notes.append, target_ms=12000, checkpoint=boom)
    assert shots["BAR"] and any(n.startswith("Checkpoint skipped") for n in notes)


def test_plan_storyboard_resumes_before_it_plans():
    import ast
    src = open("llm.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "plan_storyboard")
    body = ast.get_source_segment(src, fn)
    assert body.index('resume = load_plan_checkpoint(payload.get("checkpoint"), plan_fp)') \
        < body.index('stage[0] = "treatment"')
    # The worker's own bookkeeping never reaches the fingerprint — the stage
    # memo's pointer included (LLM-7), which a retry carries and a first
    # attempt does not. The draft board too: a retry copies the failed
    # attempt's draft, and a fingerprint that read it would never resume.
    assert 'if k not in ("checkpoint", "result", "stage_memo", "draft")' in body
    assert body.index('_checkpoint("planned"') < body.index('"Continuity: writing storyboard"')
