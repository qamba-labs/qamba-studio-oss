"""The planner runs its independent stages together (storyplan `parallel`).

What these pin:
  * `parallel=n` produces the SAME plan as `parallel=1` from the same answers —
    the only thing allowed to change is how long it takes;
  * it does take less time, on a fake model that sleeps per call;
  * never more than `n` calls are in flight, whatever is running;
  * the draft board is published once per phase, in order, and a draft that
    fails never costs the plan;
  * the timing summary and the voice prewarm behave as documented.
"""
import json
import threading
import time
import types

import pytest

import storyplan as sp


CAST = ["Leon", "Mara"]


EXTRA = ["Ivo", "Sela"]


def _scene(slug, typ="dialogue", env="Bar", cast=None):
    cast = cast or CAST
    a, b = cast[0], cast[1]
    return {
        "slug": slug, "type": typ, "duration_ms": 12000, "environment": env,
        "purpose": f"scene {slug} turns the story", "cast": list(cast),
        "beats": [
            {"label": f"{slug} opening", "action": "They meet at the counter.",
             "dialogue": [{"speaker": a, "line": "You came back."},
                          {"speaker": b, "line": "I never left the city."}]},
            {"label": f"{slug} turn", "action": "She slides the locket across.",
             "dialogue": [{"speaker": a, "line": "Where did you find it?"}]},
        ],
    }


def _story(big=False):
    extra = [{"name": nm, "role": "supporting", "identity_line": f"{nm}'s look",
              "voice": f"{nm}'s voice"} for nm in EXTRA] if big else []
    scenes = ([_scene(f"S{i}", cast=(CAST if i % 2 else EXTRA)) for i in range(9)]
              if big else [_scene("A"), _scene("B", env="Roof"), _scene("C", "action")])
    return {
        "title": "Night Counter",
        "world": {"era": "2087", "palette": "teal, rust"},
        "characters": [
            {"name": "Leon", "role": "lead", "identity_line": "short black hair, grey coat",
             "voice": "a low, tired voice"},
            {"name": "Mara", "role": "lead", "identity_line": "red coat, silver earrings",
             "voice": "a bright, quick voice"},
        ] + extra,
        "environments": [
            {"name": "Bar", "identity_line": "neon bar", "features": ["the counter"]},
            {"name": "Roof", "identity_line": "rain-slick roof", "features": ["the vent"]},
        ],
        "scenes": scenes,
        "soundscape": "hum", "music": "synth",
    }


def _content(messages):
    try:
        return json.loads(messages[0]["content"])
    except Exception:  # noqa: BLE001
        return {}


def _shots_for(scene):
    shots = []
    cams = ["a wide establishing shot; static",
            "a close-up; the camera pushes in with small amplitude at slow speed",
            "an over-the-shoulder medium; the camera holds"]
    for i, b in enumerate(scene["beats"]):
        shots.append({"beat": b["label"], "duration_ms": 4000, "camera": cams[i % 3],
                      "action": b["action"], "cast": list(scene.get("cast") or CAST),
                      "dialogue": [dict(d) for d in b.get("dialogue") or []]})
    shots.append({"beat": scene["beats"][-1]["label"], "duration_ms": 3000,
                  "camera": cams[2], "action": "They take it in.",
                  "cast": list(scene.get("cast") or CAST), "dialogue": []})
    return shots


def make_ask(delay=0.0, calls=None, inflight=None, big=False):
    """A model whose answer depends only on the stage and the request — never
    on call ORDER — so a sequential and a parallel run get the same answers."""
    lock = threading.Lock()

    def ask(stage, contract, messages, max_tokens):
        if inflight is not None:
            with lock:
                inflight["now"] += 1
                inflight["max"] = max(inflight["max"], inflight["now"])
        try:
            if delay:
                time.sleep(delay)
            if calls is not None:
                with lock:
                    calls.append(stage)
            doc = _content(messages)
            if stage == "writer":
                return json.dumps(_story(big))
            if stage == "editor":
                return json.dumps({"notes": [], "revised": _story(big)})
            if stage == "character":
                who = doc.get("rewrite_only")
                out = []
                for sc in doc.get("scenes") or []:
                    out.append({"slug": sc["slug"], "beats": [
                        {"idx": b["idx"], "dialogue": [
                            {"speaker": d["speaker"],
                             "line": ("So " + d["line"][0].lower() + d["line"][1:])
                             if d.get("mine") else d["line"]}
                            for d in b["dialogue"] if d["speaker"] == who]}
                        for b in sc["beats"]]})
                return json.dumps({"scenes": out})
            if stage == "blocking":
                return json.dumps({"scenes": [
                    {"slug": s["slug"], "map": f"{s['slug']} map",
                     "start": {nm: {"at": "the counter", "facing": "the door",
                                    "doing": "standing"} for nm in s.get("cast") or []},
                     "beats": []}
                    for s in doc.get("scenes") or []]})
            if stage == "cinematographer":
                return json.dumps({"scenes": [
                    {"slug": s["slug"], "shots": _shots_for(s)}
                    for s in doc.get("scenes") or []]})
            if stage == "composer":
                return json.dumps({"idiom": "slow strings", "instruments": ["cello"],
                                   "bpm": 72, "cues": []})
            return json.dumps({"scenes": []})       # voice, choreographer, …
        finally:
            if inflight is not None:
                with lock:
                    inflight["now"] -= 1

    return ask


def run(parallel, **kw):
    drafts = []
    story, shots, notes = sp.run_pipeline(
        brief_json="{}", treatment="", ask=kw.pop("ask", make_ask()),
        note=lambda s: None, target_ms=36000, want_score=True,
        parallel=parallel,
        draft=kw.pop("draft", lambda phase, st, sh: drafts.append(
            (phase, json.loads(json.dumps(sp.draft_outline(st, sh, phase)))))),
        **kw)
    return story, shots, drafts


def _canon(x):
    return json.dumps(x, sort_keys=True, ensure_ascii=False)


# ----------------------------------------------------------- same answers ---
def test_parallel_plans_the_same_episode_as_sequential():
    s1, sh1, _ = run(1)
    s4, sh4, _ = run(4)
    assert _canon(s1) == _canon(s4)
    assert _canon(sh1) == _canon(sh4)
    # and the stages really ran: both voices rewritten, blocking applied,
    # every scene shot, the score written
    lines = [d["line"] for s in s4["scenes"] for b in s4["scenes"][0]["beats"]
             for d in b["dialogue"]]
    assert any(l.startswith("So you came back") for l in lines)
    assert any(l.startswith("So i never left") for l in lines)
    assert all(s.get("blocking") for s in s4["scenes"])
    assert set(sh4) == {"A", "B", "C"} and all(sh4.values())
    assert s4.get("score", {}).get("idiom") == "slow strings"


def test_parallel_is_faster_on_a_slow_model():
    # Nine scenes and four speakers: sequentially that is four voice passes and
    # two camera batches one after another; in parallel each is one round, and
    # blocking hides behind the dialogue. The critical path roughly halves.
    t0 = time.monotonic()
    s1, sh1, _ = run(1, ask=make_ask(delay=0.1, big=True))
    seq = time.monotonic() - t0
    t0 = time.monotonic()
    s4, sh4, _ = run(4, ask=make_ask(delay=0.1, big=True))
    par = time.monotonic() - t0
    assert _canon(s1) == _canon(s4) and _canon(sh1) == _canon(sh4)
    assert par < seq * 0.75, (seq, par)


def test_never_more_calls_in_flight_than_allowed():
    inflight = {"now": 0, "max": 0}
    run(2, ask=make_ask(delay=0.05, inflight=inflight))
    assert inflight["max"] <= 2
    inflight = {"now": 0, "max": 0}
    run(4, ask=make_ask(delay=0.05, inflight=inflight))
    assert 2 <= inflight["max"] <= 4


def test_every_stage_still_runs_in_parallel_mode():
    calls = []
    run(4, ask=make_ask(calls=calls))
    for stage in ("writer", "editor", "voice", "character", "blocking",
                  "cinematographer", "choreographer", "composer"):
        assert stage in calls, stage
    assert calls.count("character") == 2          # one per speaker
    assert calls.count("cinematographer") >= 3     # one batch per scene


def test_a_failed_camera_batch_fails_the_plan_as_before():
    base = make_ask()

    def ask(stage, contract, messages, max_tokens):
        if stage == "cinematographer" and "\"B\"" in messages[0]["content"]:
            raise RuntimeError("provider down")
        return base(stage, contract, messages, max_tokens)

    with pytest.raises(RuntimeError, match="provider down"):
        run(4, ask=ask)


# ------------------------------------------------------------------ drafts ---
def test_drafts_arrive_once_per_phase_in_order():
    _, _, drafts = run(4)
    assert [p for p, _ in drafts] == list(sp.DRAFT_PHASES)
    first = drafts[0][1]
    assert first["title"] == "Night Counter"
    assert [s["slug"] for s in first["scenes"]] == ["A", "B", "C"]
    assert first["scenes"][0]["shots"] is None             # no camera yet
    assert first["scenes"][0]["first_line"] == "Leon: You came back."
    camera = dict(drafts)["camera"]
    assert all(s["shots"] for s in camera["scenes"])


def test_a_failing_draft_never_costs_the_plan():
    def boom(*_a):
        raise RuntimeError("row update refused")
    story, shots, _ = run(4, draft=boom)
    assert shots and story["scenes"]


def test_the_draft_is_bounded():
    st = _story()
    st["scenes"] = [_scene(f"S{i}") for i in range(60)]
    st["scenes"][0]["purpose"] = "x " * 400
    d = sp.draft_outline(st, None, "story")
    assert len(d["scenes"]) == 40
    assert len(d["scenes"][0]["purpose"]) <= 180
    assert sp.draft_outline(st, None, "nonsense")["phase"] == "story"
    assert len(json.dumps(d)) < 40_000


def test_the_ui_knows_every_draft_phase():
    import pathlib
    ui = pathlib.Path(__file__).resolve().parents[2] / "src" / "lib" / "planDraft.ts"
    src = ui.read_text(encoding="utf-8")
    for phase in sp.DRAFT_PHASES:
        assert f'"{phase}"' in src, phase


# ------------------------------------------------------------- helpers ------
def test_gather_keeps_input_order_and_returns_failures():
    def slow(v, d):
        time.sleep(d)
        return v

    def bad():
        raise ValueError("no")

    out = sp._gather([lambda: slow(1, 0.05), bad, lambda: slow(3, 0)], 3)
    assert out[0] == (1, None) and out[2] == (3, None)
    assert isinstance(out[1][1], ValueError)


def test_plan_parallelism_defaults_and_overrides(monkeypatch):
    import llm
    monkeypatch.delenv("PLAN_PARALLEL", raising=False)
    assert llm.plan_parallelism({}, "claude-api") == llm.PLAN_PARALLEL_DEFAULT
    assert llm.plan_parallelism({}, "ollama-local") == 1
    assert llm.plan_parallelism({"plan_parallel": 2}, "claude-api") == 2
    assert llm.plan_parallelism({"plan_parallel": 99}, "claude-api") == 8
    monkeypatch.setenv("PLAN_PARALLEL", "1")
    assert llm.plan_parallelism({}, "claude-api") == 1


def test_timing_summary_and_line():
    import llm
    summary = llm.plan_timing_summary(
        {"phases": {"context": 1200, "pipeline": 90000, "measure": 30000},
         "spans": [["writer", 0, 40000]], "parallel": 4},
        {"writer": {"ms": 40000, "calls": 1, "out": 9000},
         "cinematographer": {"ms": 50000, "calls": 3, "out": 12000}},
        130000)
    assert summary["total_ms"] == 130000
    assert summary["stages"]["cinematographer"] == {"ms": 50000, "calls": 3, "out": 12000}
    line = llm.plan_timing_line(summary)
    assert line.startswith("plan timing: 130.0s total, pipeline 90.0s (parallel 4)")
    # longest first, and the pipeline phase is the headline rather than a part
    assert line.index("cinematographer") < line.index("writer") < line.index("measure")
    assert "pipeline 90.0s —" not in line


# ------------------------------------------------------------ voice prewarm --
def _fake_ds(monkeypatch, designed, recorded, enabled=True):
    import sys
    eng = types.SimpleNamespace(ENGINES={"breeze", "qwen"},
                                can_design=lambda e: e in {"breeze", "qwen"})

    def design_voice(name, voice, identity_line, project_id, engine="breeze"):
        designed.append((name, voice, identity_line, engine))
        return {"asset_id": f"asset-{name}", "ref_text": "t", "instruction": "i"}

    def plan_lines(beats, cast):
        by = {c["name"]: c for c in cast}
        out = []
        for b in beats:
            for d in b["dialogue"]:
                if d["speaker"] in by:
                    out.append({"speaker": d["speaker"], "line": d["line"],
                                "order": len(out) + 1,
                                "voice": by[d["speaker"]]["doc"]})
        return out or None

    ds = types.SimpleNamespace(
        ENG=eng, designer_for=lambda e: "breeze",
        resolve_provider=lambda want, log=None: (want or "breeze", None),
        design_voice=design_voice, enabled=lambda: enabled,
        _voice_of_doc=lambda doc: doc.get("breeze_voice") or doc.get("el_voice_id"),
        plan_lines=plan_lines,
        measure_lines=lambda items, pid: recorded.extend(items) or {})
    monkeypatch.setitem(sys.modules, "dialogue_synth", ds)
    return ds


def test_prewarm_designs_only_the_uncast_and_reads_the_row_it_will_cast(monkeypatch):
    import llm
    designed, recorded = [], []
    _fake_ds(monkeypatch, designed, recorded)
    bible = [{"id": "e1", "kind": "character", "name": "Leon",
              "identity_line": "the row's own line", "doc": {"voice": "row voice"}},
             {"id": "e2", "kind": "character", "name": "Mara",
              "identity_line": "x", "doc": {"breeze_voice": {"asset_id": "old"}}}]
    pw = llm.VoicePrewarm("P", bible, "breeze")
    st = _story()
    st["characters"].append({"name": "Ivo", "identity_line": "a new face",
                             "voice": "gravel"})
    pw.designs(st)
    pw.wait_designs()
    # Mara is already cast: skipped. Leon exists uncast: the ROW's inputs.
    # Ivo is new: what his new row will be written from.
    assert designed == [("Leon", "row voice", "the row's own line", "breeze"),
                        ("Ivo", "gravel", "a new face", "breeze")]
    pw.lines(st)
    pw.wait_lines()
    speakers = {it["speaker"] for it in recorded}
    assert speakers == {"Leon", "Mara"}
    leon = next(it for it in recorded if it["speaker"] == "Leon")
    assert leon["voice"]["breeze_voice"]["asset_id"] == "asset-Leon"


def test_prewarm_records_nothing_for_a_billed_engine(monkeypatch):
    import llm
    designed, recorded = [], []
    _fake_ds(monkeypatch, designed, recorded)
    pw = llm.VoicePrewarm("P", [], "elevenlabs")
    pw.designs(_story())
    pw.lines(_story())
    pw.wait_lines()
    assert designed == [] and recorded == []


# ------------------------------------------------------------- the wiring ---
def test_plan_storyboard_wires_parallelism_drafts_timings_and_prewarm():
    import ast
    src = open("llm.py", encoding="utf-8").read()
    fn = next(n for n in ast.walk(ast.parse(src))
              if isinstance(n, ast.FunctionDef) and n.name == "plan_storyboard")
    body = ast.get_source_segment(src, fn)
    assert "parallel=parallel, draft=publish_draft" in body
    assert '"timings": timings' in body
    # the casting loop and the timing pass find the prewarmed clips, never
    # race them
    assert body.index("prewarm.wait_designs()") < body.index("DS.resolve_provider(want")
    assert body.index("prewarm.wait_lines()") < body.index("DS.measure_lines(items")
    # the memo, the checkpoints and the draft all write the payload whole, from
    # several threads: every one of them holds the payload lock
    assert "plan_stage_memo(jid, payload, plan_fp, lock=payload_lock)" in body
    assert "with payload_lock:\n            save_plan_checkpoint(" in body
    assert 'with payload_lock:\n            payload["draft"] = d' in body
