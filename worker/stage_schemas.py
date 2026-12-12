"""What shape a planning stage's answer must have, and how each provider is told.

LLM-1. Every planner stage asked for JSON in prose and repaired what came back:
`json_repair`, the stranded-flag regex and per-scene salvage in
`storyplan.parse_blocking` ("one malformed key cost ALL TEN scenes"), and an
escalation to a DIFFERENT model when an answer would not parse at all. A
constrained decoder removes that class at the source. The hazard is the other
direction, and it decides everything below: A CLOSED SCHEMA FORBIDS EVERY KEY
IT DOES NOT LIST. OpenAI strict mode, Anthropic structured outputs and an
Ollama grammar all enforce `additionalProperties: false` by construction, so a
schema that forgets `continues`, `offscreen`, `fight` or `positions` does not
raise — the model simply stops being able to write them, and the pipeline reads
their absence as "no".

So there are two levels, chosen per stage:

  JSON     The answer is one well-formed JSON object. Syntax only: nothing is
           forbidden, so nothing can be stripped. It still ends the malformed
           document class (the stranded `"doing":"exits":true` was a syntax
           error). Sent where the provider has a syntax-only mode — OpenAI's
           `json_object`, Ollama's `format: "json"`. Anthropic has none, so
           there it is unconstrained and the repair path stands, as before.

  SCHEMA   A closed schema, used ONLY where it is complete by construction:
           the stages whose answer the pipeline reads through a small fixed set
           of keys, with the schema DERIVED FROM THE EXAMPLE THE CONTRACT SHOWS
           THE MODEL (`schema_from_contract`). The contract is the one source:
           the model is told that shape, and the constraint is exactly that
           shape, so the two cannot drift. `test_stage_schemas.py` proves the
           other half — every key the merge that consumes the answer reads is
           in the schema.

Left at JSON, deliberately:
  writer, editor  the story object is open-ended — `normalize_story` carries
                  optional fields (`fight`, `loras`, `vfx_ref`, `outfits`,
                  `depicts`, `fixed_to`, …) that a strict schema would silently
                  strip, and the editor returns the whole story.
  cinematographer shots carry `continues`, `offscreen` and `positions`, and
                  `positions` is keyed by character NAME.
  blocking        `start` and every beat's `changes` are keyed by character
                  NAME. A strict schema cannot express open keys (every object
                  must be `additionalProperties: false`), so constraining it
                  would need a new answer format — and blocking is the stage
                  whose malformed JSON cost whole plans, which the JSON level
                  alone already ends.
  composer        its answer becomes `story["score"]` WHOLE, and score_prompt
                  reads `vocal` and `time_signature` off it — keys the contract's
                  example never shows, written when a film is a musical or is
                  not in 4/4. A schema derived from the example would forbid
                  exactly those, so the one stage that looked closed is not.

A constraint a provider rejects is dropped INSIDE the call (see `llm.py`): a
400 is not transient, so letting it reach the backend chain would end the plan
rather than planning without the constraint. Validators and repair keep running
either way — a grammar is a floor, not proof (some providers accept array
bounds and ignore them).
"""
import hashlib
import json
import os

#: Stages whose answer is fully described by the contract's own example, and
#: is consumed through a fixed set of keys (merge_voice_pass,
#: merge_character_pass, apply_choreography).
SCHEMA_STAGES = ("voice", "character", "punchup", "choreographer")

#: Stages that answer in JSON but must not be closed (see the module note).
JSON_STAGES = ("writer", "editor", "blocking", "cinematographer", "composer")

LEVEL_JSON = "json"
LEVEL_SCHEMA = "schema"

_cache = {}


def _balanced(text, start):
    """End index of the JSON object opening at `start`, string-aware."""
    depth, in_str, esc = 0, False, False
    for i in range(start, len(text)):
        c = text[i]
        if esc:
            esc = False
        elif c == "\\":
            esc = True
        elif c == '"':
            in_str = not in_str
        elif not in_str:
            if c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
                if depth == 0:
                    return i
    return -1


def contract_example(contract):
    """The JSON example a contract shows the model, parsed; None if it has none.

    The example follows "Return ONLY JSON". Its strings are prose written for a
    reader and some wrap across lines, which strict JSON forbids inside a
    string, hence `strict=False`."""
    i = (contract or "").find("Return ONLY JSON")
    if i < 0:
        return None
    a = contract.find("{", i)
    if a < 0:
        return None
    b = _balanced(contract, a)
    if b < 0:
        return None
    try:
        return json.loads(contract[a:b + 1], strict=False)
    except ValueError:
        return None


def schema_of(value):
    """A closed JSON schema for an example value: every key it shows, all of
    them required, nothing else allowed. Pure."""
    if isinstance(value, dict):
        return {"type": "object",
                "properties": {k: schema_of(v) for k, v in value.items()},
                "required": list(value),
                "additionalProperties": False}
    if isinstance(value, list):
        return {"type": "array",
                "items": schema_of(value[0]) if value else {"type": "string"}}
    if isinstance(value, bool):
        return {"type": "boolean"}
    if isinstance(value, int):
        return {"type": "integer"}
    if isinstance(value, float):
        return {"type": "number"}
    return {"type": "string"}


def schema_from_contract(contract):
    """The closed schema a contract's example describes, or None."""
    key = hashlib.sha256((contract or "").encode("utf-8")).hexdigest()
    if key not in _cache:
        ex = contract_example(contract)
        _cache[key] = schema_of(ex) if isinstance(ex, dict) else None
    return _cache[key]


def enabled():
    """`QAMBA_STAGE_SCHEMA=0` turns every constraint off (a model that answers
    worse under a grammar, or a provider whose support is in doubt), with no
    redeploy. Unset is on."""
    return os.environ.get("QAMBA_STAGE_SCHEMA", "").strip() not in ("0", "false", "no")


def for_stage(stage_id, contract):
    """{level, name, schema} for one stage's answer, or None to send nothing.

    Keyed by the CONTRACT TEXT the call actually carries, so a stage re-asked
    with its contract (the dialogue revision, the choreographer's repair) is
    constrained to the same shape, and a contract edited tomorrow constrains
    to its new example with no second list to update."""
    if not enabled():
        return None
    name = f"{stage_id}_answer"
    if stage_id in SCHEMA_STAGES:
        sch = schema_from_contract(contract)
        if sch:
            return {"level": LEVEL_SCHEMA, "name": name, "schema": sch}
        return {"level": LEVEL_JSON, "name": name, "schema": None}
    if stage_id in JSON_STAGES:
        return {"level": LEVEL_JSON, "name": name, "schema": None}
    return None


# ------------------------------------------------ per-provider translation ---
def openai_response_format(constraint):
    if not constraint:
        return None
    if constraint["level"] == LEVEL_SCHEMA and constraint.get("schema"):
        return {"type": "json_schema",
                "json_schema": {"name": constraint["name"], "strict": True,
                                "schema": constraint["schema"]}}
    return {"type": "json_object"}


#: Models Anthropic documents structured outputs for. Prefix-matched; anything
#: else is sent unconstrained rather than risking a 400 per stage.
ANTHROPIC_STRUCTURED = ("claude-fable", "claude-mythos", "claude-opus-5",
                        "claude-opus-4-8", "claude-opus-4-5", "claude-opus-4-1",
                        "claude-sonnet-5", "claude-haiku-5", "claude-haiku-4-5")


def anthropic_output_format(constraint, model):
    """`output_config.format` for a SCHEMA-level stage on a model that has it.

    Anthropic has no syntax-only JSON mode, so a JSON-level stage sends
    nothing. This is not a forced tool — Fable 5.1 refuses `tool_choice`
    `any`/`tool` while its thinking is always on (LLM-6), and structured
    outputs are documented to work with thinking."""
    if (not constraint or constraint["level"] != LEVEL_SCHEMA
            or not constraint.get("schema")
            or not str(model or "").startswith(ANTHROPIC_STRUCTURED)):
        return None
    return {"type": "json_schema", "schema": constraint["schema"]}


def ollama_format(constraint):
    if not constraint:
        return None
    if constraint["level"] == LEVEL_SCHEMA and constraint.get("schema"):
        return constraint["schema"]
    return "json"
