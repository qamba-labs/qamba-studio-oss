"""A retried plan replays what the failed attempt paid for (LLM-7).

The memo is keyed by the request, so an identical question gets the answer it
already had and a changed one is asked again. The rule that makes a replay
safe is WHEN an answer is kept: only once the pipeline has moved past it, so
the answer that preceded a crash is asked again rather than replayed into it.
"""
import ast
import os

import plan_memo

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class _Store:
    def __init__(self):
        self.objs, self.gets = {}, 0

    def put(self, key, obj):
        self.objs[key] = obj

    def get(self, key):
        self.gets += 1
        if key not in self.objs:
            raise FileNotFoundError(key)
        return self.objs[key]


def _attempt(store, reuse, calls, crash_after=None):
    """The protocol `plan_storyboard.ask` follows, over three stages."""
    memo = plan_memo.StageMemo("plans/checkpoints/j1/memo", put=store.put,
                               get=store.get, reuse=reuse)
    for stage in ("writer", "blocking", "cinematographer"):
        memo.commit()                               # moved past the last answer
        key = plan_memo.entry_key("fp", stage, "sys", [{"role": "user", "content": stage}])
        text = memo.lookup(key)
        if text is None:
            calls.append(stage)
            text = '{"from": "%s"}' % stage
            memo.remember(key, text)
        if stage == crash_after:
            raise RuntimeError("the job died consuming this answer")
    memo.commit()
    return memo


def test_a_retry_replays_up_to_the_failure_and_asks_the_answer_it_died_on_again():
    store, first, second = _Store(), [], []
    try:
        _attempt(store, reuse=False, calls=first, crash_after="blocking")
    except RuntimeError:
        pass
    assert first == ["writer", "blocking"]
    memo = _attempt(store, reuse=True, calls=second)
    assert second == ["blocking", "cinematographer"]       # the writer was replayed
    assert memo.hits == 1


def test_a_first_attempt_never_looks_anything_up():
    store = _Store()
    _attempt(store, reuse=False, calls=[])
    assert store.gets == 0


def test_the_key_is_the_request_so_a_changed_question_misses():
    a = plan_memo.entry_key("fp", "writer", ["head", "tail"], [{"c": 1}], 16000, "json")
    assert a == plan_memo.entry_key("fp", "writer", ["head", "tail"], [{"c": 1}], 16000, "json")
    assert a != plan_memo.entry_key("fp", "writer", ["head", "tail"], [{"c": 2}], 16000, "json")
    assert a != plan_memo.entry_key("fp2", "writer", ["head", "tail"], [{"c": 1}], 16000, "json")
    assert a != plan_memo.entry_key("fp", "writer", ["head", "tail"], [{"c": 1}], 16000, None)


def test_a_write_that_fails_costs_the_retry_time_never_the_plan():
    def put(key, obj):
        raise OSError("bucket unreachable")
    seen = []
    memo = plan_memo.StageMemo("p", put=put, get=lambda k: None, log=seen.append,
                               on_first_save=lambda: seen.append("pointer"))
    memo.remember("k", '{"a": 1}')
    memo.commit()
    assert memo.saved == 0 and memo.pending == [] and seen[0] == "pointer"
    assert "not saved" in seen[-1]


def test_plan_storyboard_keeps_an_answer_only_after_moving_past_it_and_only_if_usable():
    src = open(os.path.join(HERE, "llm.py"), encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "plan_storyboard")
    body = ast.get_source_segment(src, fn)
    ask = body[body.index("    def ask("):body.index("    # ---- stage 0")]
    assert ask.index("memo.commit()") < ask.index("memo.lookup(m_key)") \
        < ask.index("complete_stage(")
    assert "if readable_json(text):\n            memo.remember(m_key, text)" in ask
    cp = body[body.index("    def _checkpoint("):]
    assert cp.index("memo.commit()") < cp.index("save_plan_checkpoint(")
    assert body.index("memo = plan_stage_memo(") < body.index('stage[0] = "treatment"')
