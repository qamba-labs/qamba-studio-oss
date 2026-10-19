"""A19: a retake brief is verified against the revised shots, never assumed.

RIVALS b6 kept its "standing water" through a "no puddles" edit and Rei EP04
b45 kept cutting twice through a oner request, while the reviser reported both
clean. Removal and oner asks are checked mechanically; everything else by a
judge that must quote the revised text verbatim.
"""
import ast

import revise_check as RC

SHOTS = [
    {"n": 1, "action": "Ren crosses the courtyard to the steps", "camera": "a wide shot",
     "sfx": "rain on stone", "dialogue": [], "cast": ["Ren"]},
    {"n": 2, "action": "Lian waits on the wet steps beside standing water", "camera": "a medium shot",
     "sfx": "", "dialogue": [{"speaker": "Lian", "line": "You're late."}], "cast": ["Lian"]},
    {"n": 3, "action": "Ren stops at the bottom step", "camera": "a close-up on Ren",
     "sfx": "", "dialogue": [{"speaker": "Ren", "line": "The bridge was out."}], "cast": ["Ren"]},
]


def test_a_removal_that_did_not_land_is_reported():
    bad = RC.removal_violations(["no puddles or standing water"], SHOTS)
    assert bad == ["shot 2 action still mentions 'standing water'"]


def test_a_removal_is_plural_tolerant_and_clean_shots_pass():
    assert RC.removal_violations(["remove the puddle"], [{**SHOTS[0], "action": "puddles everywhere"}])
    clean = RC.apply_revision(SHOTS, {"shots": [{"n": 2, "action": "Lian waits on the dry steps"}]})
    assert RC.removal_violations(["no puddles or standing water"], clean) == []


def test_a_request_about_behaviour_is_not_a_removal():
    # "without" mid-sentence describes what someone does; it names nothing to delete
    assert RC._things("she walks in without looking at him") == []
    assert RC._things("lose the hat") == ["hat"]
    assert RC._things("get rid of the rain from the courtyard") == ["rain"]


def test_a_oner_request_with_two_surviving_shots_is_unverified():
    two = RC.apply_revision(SHOTS, {"drop_shots": [3]})
    out = RC.check(["make it one continuous shot"], two)
    assert len(out) == 1 and out[0]["retry"] and "2 shots still cut" in out[0]["why"]
    one = RC.apply_revision(SHOTS, {"shots": [{"n": 1, "action": "one move"}], "drop_shots": [2, 3]})
    assert RC.check(["no cuts"], one) == []


def test_apply_revision_uses_the_drops_that_took_effect():
    # storyplan.dropped_beats may refuse a drop; the caller passes what survived
    got = RC.apply_revision(SHOTS, {"drop_shots": [2, 3]}, dropped_n={3})
    assert [s["n"] for s in got] == [1, 2]


def _judge(answer):
    return lambda system, user, n: answer


def test_a_quote_that_is_not_in_the_text_is_rejected():
    fake = {"r1": {"verdict": "done", "evidence": [
        {"shot": 3, "field": "camera", "quote": "a slow push in on Ren"}]}}   # confabulated
    out = RC.check(["make the close-up a slow push in"], SHOTS, _judge(fake))
    assert len(out) == 1 and out[0]["retry"]
    assert "without a verbatim quote" in out[0]["why"]


def test_a_quote_shorter_than_eight_characters_is_rejected():
    fake = {"r1": {"verdict": "done", "evidence": [{"shot": 3, "field": "camera", "quote": "on Ren"}]}}
    assert RC.check(["frame Ren closer"], SHOTS, _judge(fake))


def test_a_verbatim_quote_verifies_the_ask():
    fake = {"r1": {"verdict": "done", "evidence": [
        {"shot": 3, "field": "dialogue", "quote": "The bridge was out."}]}}
    assert RC.check(["have Ren explain why he is late"], SHOTS, _judge(fake)) == []


def test_contradicted_and_missing_are_both_unverified():
    for verdict, why in (("contradicted", "opposite"), ("missing", "not visible")):
        out = RC.check(["Lian smiles"], SHOTS, _judge({"r1": {"verdict": verdict, "evidence": []}}))
        assert out and why in out[0]["why"]


def test_a_judge_failure_verifies_nothing_and_does_not_raise():
    def boom(*a):
        raise RuntimeError("backend down")
    out = RC.check(["Lian smiles", "no puddles"], [SHOTS[0]], boom)
    assert out == [{"request": "Lian smiles", "retry": False,
                    "why": "not checked (the judge was unavailable)"}]


def test_the_judge_is_only_asked_what_it_must_judge():
    seen = []

    def judge(system, user, n):
        seen.append((user, n))
        return {"r1": {"verdict": "missing", "evidence": []}}
    RC.check(["no puddles", "one continuous shot", "Lian smiles"], SHOTS, judge)
    assert len(seen) == 1 and seen[0][1] == 1 and '"r1": "Lian smiles"' in seen[0][0]


def test_the_schema_is_closed_and_keyed_per_request():
    s = RC.judge_schema(2, [1, 2, 3])
    assert s["additionalProperties"] is False and s["required"] == ["r1", "r2"]
    ev = s["properties"]["r1"]["properties"]["evidence"]["items"]
    assert ev["additionalProperties"] is False and ev["properties"]["shot"]["enum"] == [1, 2, 3]


def test_revise_block_checks_before_it_writes():
    src = open("llm.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "revise_block")
    body = ast.get_source_segment(src, fn)
    assert body.index("unverified = _unverified(revision, drop_ids)") < \
        body.index('sb.patch(f"beats?id=eq.{beat_id}", patch)')
    assert '"unverified_requests": unverified_requests' in body


def test_the_contract_asks_for_the_requests():
    import storyplan as SP
    assert '"requests": [' in SP.REVISE_CONTRACT and "Do not add asks the note does not make" \
        in SP.REVISE_CONTRACT
