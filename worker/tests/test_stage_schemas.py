"""Schema-constrained planner answers (LLM-1), and the proof they strip nothing.

A closed schema does not fail when it forgets a key: the model simply can no
longer write it, and the pipeline reads the absence as "no". So the schema
stages are exactly the ones whose answer is consumed through a fixed set of
keys, the schema is DERIVED from the example the contract shows the model, and
the consumer is read with `ast` here to prove every key it takes off the answer
is one the schema allows.
"""
import ast
import inspect
import os
import re

import storyplan
import stage_schemas as T

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

#: Each schema stage: the contract its calls carry, and the function that
#: consumes the answer (and the name of the parameter the answer arrives in).
CONSUMERS = {
    "voice": (storyplan.VOICE_CONTRACT, storyplan.merge_voice_pass, "data"),
    "punchup": (storyplan.PUNCHUP_CONTRACT, storyplan.merge_voice_pass, "data"),
    "character": (storyplan.CHARACTER_VOICE_CONTRACT, storyplan.merge_character_pass, "data"),
    "choreographer": (storyplan.CHOREOGRAPHER_CONTRACT, storyplan.apply_choreography, "data"),
}


def _keys_in(schema, out=None):
    out = set() if out is None else out
    if schema.get("type") == "object":
        for k, v in schema["properties"].items():
            out.add(k)
            _keys_in(v, out)
    elif schema.get("type") == "array":
        _keys_in(schema["items"], out)
    return out


def _closed(schema):
    if schema.get("type") == "object":
        assert schema["additionalProperties"] is False
        assert sorted(schema["required"]) == sorted(schema["properties"])
        return all(_closed(v) for v in schema["properties"].values())
    if schema.get("type") == "array":
        return _closed(schema["items"])
    return True


def _names(node):
    return {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}


def _answer_keys(fn, seed):
    """Every key read off a value that flows from `seed` in `fn`'s body.

    A small taint pass: a name bound (by assignment, for-loop or
    comprehension) from an expression that mentions a tainted name is itself
    tainted, iterated to a fixed point. It OVER-approximates — `zip(new, old)`
    taints the story's own `old` too — which errs toward demanding more of the
    schema, never less."""
    tree = ast.parse(inspect.getsource(fn))
    tainted = {seed}
    while True:
        before = len(tainted)
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and _names(node.value) & tainted:
                for t in node.targets:
                    tainted |= _names(t)
            elif isinstance(node, (ast.For, ast.comprehension)) and _names(node.iter) & tainted:
                tainted |= _names(node.target)
        if len(tainted) == before:
            break
    keys = set()
    for node in ast.walk(tree):
        obj = key = None
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and node.func.attr == "get" and node.args
                and isinstance(node.args[0], ast.Constant)):
            obj, key = node.func.value, node.args[0].value
        elif isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Constant):
            obj, key = node.value, node.slice.value
        if isinstance(key, str) and _names(obj) & tainted:
            keys.add(key)
    return keys


def test_every_schema_stage_derives_a_closed_schema_from_its_own_contract():
    for stage, (contract, _, _) in CONSUMERS.items():
        c = T.for_stage(stage, contract)
        assert c["level"] == T.LEVEL_SCHEMA, stage
        assert _closed(c["schema"]), stage
    assert set(CONSUMERS) == set(T.SCHEMA_STAGES)


def test_no_key_the_merge_reads_off_the_answer_can_be_stripped_by_its_schema():
    for stage, (contract, fn, seed) in CONSUMERS.items():
        read = _answer_keys(fn, seed)
        allowed = _keys_in(T.schema_from_contract(contract))
        assert read, f"{stage}: the taint pass found nothing — it is broken"
        assert read <= allowed, (
            f"{stage}: {fn.__name__} reads {sorted(read - allowed)} off the answer, "
            f"which its schema forbids the model to write")


def test_the_schema_is_the_contracts_own_example_and_nothing_more():
    # Maestro's warning, pinned from our side: any key the contract asks for
    # must be in the schema, and vice versa — true here by construction.
    for stage, (contract, _, _) in CONSUMERS.items():
        ex = T.contract_example(contract)
        assert _keys_in(T.schema_of(ex)) == _keys_in(T.schema_from_contract(contract))


def test_every_json_stage_storyplan_asks_for_has_a_level_and_the_open_ones_stay_open():
    asked = set(re.findall(r'\bask\(\s*"([a-z_]+)"', open(os.path.join(HERE, "storyplan.py")).read()))
    assert asked, "found no ask() calls"
    assert asked <= set(T.SCHEMA_STAGES) | set(T.JSON_STAGES), asked
    for stage in ("writer", "editor", "cinematographer", "blocking", "composer"):
        c = T.for_stage(stage, "Return ONLY JSON: {\"x\": 1}")
        assert c["level"] == T.LEVEL_JSON and c["schema"] is None, stage


def test_blocking_cannot_be_closed_because_its_keys_are_character_names():
    ex = T.contract_example(storyplan.BLOCKING_CONTRACT)
    start = ex["scenes"][0]["start"]
    assert list(start) == ["CharacterName"], "a closed schema would demand this literal key"


def test_the_composer_stays_open_because_score_prompt_reads_keys_its_example_lacks():
    src = open(os.path.join(HERE, "score_prompt.py")).read()
    read = set(re.findall(r'score\.get\("([a-z_]+)"\)', src))
    shown = _keys_in(T.schema_from_contract(storyplan.COMPOSER_CONTRACT))
    assert read - shown, "the composer could be closed now — revisit SCHEMA_STAGES"
    assert "composer" not in T.SCHEMA_STAGES


def test_the_switch_turns_every_constraint_off(monkeypatch):
    monkeypatch.setenv("QAMBA_STAGE_SCHEMA", "0")
    assert T.for_stage("voice", storyplan.VOICE_CONTRACT) is None
    assert T.for_stage("writer", storyplan.WRITER_CONTRACT) is None


def test_each_provider_is_told_in_its_own_words():
    sch = T.for_stage("voice", storyplan.VOICE_CONTRACT)
    js = T.for_stage("writer", storyplan.WRITER_CONTRACT)
    rf = T.openai_response_format(sch)
    assert rf["type"] == "json_schema" and rf["json_schema"]["strict"] is True
    assert re.fullmatch(r"[A-Za-z0-9_-]{1,64}", rf["json_schema"]["name"])
    assert T.openai_response_format(js) == {"type": "json_object"}
    assert T.ollama_format(js) == "json" and T.ollama_format(sch) == sch["schema"]
    # Anthropic: schema stages only, on models documented to take it.
    assert T.anthropic_output_format(sch, "claude-opus-5")["type"] == "json_schema"
    assert T.anthropic_output_format(js, "claude-opus-5") is None
    assert T.anthropic_output_format(sch, "claude-opus-4-6") is None
