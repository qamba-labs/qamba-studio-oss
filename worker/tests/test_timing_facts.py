"""job_timings records what a render WAS, read off the submitted graph.

For the table's whole life no master_pass row carried a size (0 of 1,057 on
2026-09-25): the capture read width/frames/steps off the PAYLOAD and a master
pass's payload names a block. These pin the graph reading, the tick reading
that splits load from sampling, and the insert that must survive the new
columns not existing yet.
"""
import json
import threading

import pytest

import resolve
import sb
import timing_facts as TF


def _h3_r2v(w=1280, h=704, length=243, steps=8, refs=4, pdd=True):
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "x"}},
        "5": {"class_type": "MiniMaxH3ReferenceToVideo",
              "inputs": {"width": w, "height": h, "length": length, "prompt": "p",
                         **{f"ref_images.ref_image_{i}": [str(100 + i), 0]
                            for i in range(refs)}}},
        "7": {"class_type": "BasicScheduler", "inputs": {"steps": 20, "model": ["1", 0]}},
        "8": {"class_type": "SamplerCustomAdvanced", "inputs": {}},
        "9": {"class_type": "LoraLoaderModelOnly", "inputs": {"lora_name": "combat.safetensors"}},
        "10": {"class_type": "LoadAudio", "inputs": {"audio": "a.wav"}},
    }
    for i in range(refs):
        g[str(100 + i)] = {"class_type": "LoadImage", "inputs": {"image": f"r{i}.png"}}
    if pdd:
        g["6"] = {"class_type": "MiniMaxH3PDDAccApply", "inputs": {"nfe": str(steps)}}
    return g


def test_the_latent_builders_are_the_ones_resolve_writes_a_size_into():
    # resolve.py writes width/height/length into exactly LATENT_CLASSES; a
    # builder added there and not here is a render recorded without a size.
    assert TF.VIDEO_LATENTS == frozenset(resolve.LATENT_CLASSES)


def test_an_h3_reference_block_reads_its_size_steps_and_counts_off_the_graph():
    f = TF.graph_facts(_h3_r2v())
    assert (f["width"], f["height"], f["frames"]) == (1280, 704, 243)
    assert f["mode"] == "r2v"
    # PDD emits its own sigmas: nfe is the step count, not the scheduler's 20.
    assert f["steps"] == 8
    assert f["passes"] == 1 and f["loras"] == 1
    assert f["images_in"] == 4 and f["audio_in"] == 1 and f["videos_in"] == 0


def test_without_pdd_the_scheduler_is_the_step_count():
    assert TF.graph_facts(_h3_r2v(pdd=False))["steps"] == 20


def test_an_ltx_two_pass_graph_records_the_DELIVERED_size():
    # latent_scale 0.5: the builder carries half the size and the upsampler
    # doubles it; the browser asks the estimator about the delivered one.
    g = {"1": {"class_type": "EmptyLTXVLatentVideo",
               "inputs": {"width": 640, "height": 352, "length": 121, "batch_size": 1}},
         "2": {"class_type": "LTXVLatentUpsampler", "inputs": {}},
         "3": {"class_type": "ManualSigmas", "inputs": {"sigmas": "1.0, 0.99, 0.9, 0.5, 0.0"}},
         "4": {"class_type": "SamplerCustomAdvanced", "inputs": {}},
         "5": {"class_type": "SamplerCustomAdvanced", "inputs": {}}}
    f = TF.graph_facts(g)
    assert (f["width"], f["height"], f["frames"]) == (1280, 704, 121)
    assert f["steps"] == 4 and f["passes"] == 2 and f["mode"] == "t2v"


def test_flf_and_i2v_are_told_apart_by_what_is_wired():
    base = {"width": 832, "height": 480, "length": 124, "first_frame": ["2", 0]}
    flf = TF.graph_facts({"1": {"class_type": "MiniMaxH3ImageToVideo",
                                "inputs": {**base, "last_frame": ["3", 0]}}})
    i2v = TF.graph_facts({"1": {"class_type": "MiniMaxH3ImageToVideo", "inputs": base}})
    assert flf["mode"] == "flf" and i2v["mode"] == "i2v"


def test_a_still_batch_counts_its_pictures_as_frames():
    f = TF.graph_facts({"1": {"class_type": "EmptySD3LatentImage",
                              "inputs": {"width": 1024, "height": 1024, "batch_size": 4}},
                        "2": {"class_type": "KSampler", "inputs": {"steps": 8}}})
    assert (f["frames"], f["steps"], f["mode"]) == (4, 8, "t2i")


def test_a_linked_size_is_not_a_size():
    f = TF.graph_facts({"1": {"class_type": "EmptyLatentImage",
                              "inputs": {"width": ["9", 0], "height": 512}}})
    assert f["width"] is None and f["frames"] is None


def test_garbage_is_a_sizeless_graph_not_an_exception():
    assert TF.graph_facts(None)["width"] is None
    assert TF.graph_facts({"x": 3, "y": {"class_type": 7}})["passes"] == 0


def test_several_graphs_in_one_job_SUM_the_work_and_keep_the_largest_size():
    acc = {}
    TF.merge(acc, TF.graph_facts(_h3_r2v(w=640, h=352, length=124)))
    TF.merge(acc, TF.graph_facts(_h3_r2v(w=1280, h=704, length=243)))
    assert acc["submits"] == 2
    assert (acc["width"], acc["height"], acc["frames"]) == (1280, 704, 243)
    want = 640 * 352 / 1e6 * 124 + 1280 * 704 / 1e6 * 243
    assert acc["mp_frames"] == pytest.approx(want, rel=1e-3)


# ------------------------------------------------------------ the ticks ----
def _run(ticks, job=None):
    """Feed (t, (n, total)) ticks through a collection; return finish()."""
    TF.begin(job or {"kind": "master_pass"})
    t0 = TF._local.t0
    for dt, prog in ticks:
        TF.observe_tick(prog, now=t0 + dt)
    return TF.finish(now=t0 + ticks[-1][0] + 5)


def test_the_previous_prompts_finished_bar_does_not_start_this_job():
    f = _run([(2, (20, 20)), (4, (20, 20)), (30, (1, 20)), (40, (5, 20)), (80, (20, 20))])
    assert f["load_seconds"] == 30
    # Sampling ended where n last advanced (80), not at finish (85).
    assert f["active_seconds"] == 50


def test_the_finished_bar_lingering_through_the_decode_is_not_sampling():
    f = _run([(10, (1, 6)), (20, (6, 6)), (22, (6, 6)), (60, (6, 6))])
    assert f["active_seconds"] == 10


def test_a_second_sampler_phase_is_added_not_restarted():
    # A split pass: stage 1 at n/18, then stage 2 at n/5.
    f = _run([(10, (1, 18)), (40, (18, 18)), (50, (1, 5)), (60, (5, 5))])
    assert f["load_seconds"] == 10
    assert f["active_seconds"] == 30 + 10


def test_windows_of_the_same_length_are_separate_phases():
    f = _run([(10, (1, 8)), (20, (8, 8)), (30, (0, 8)), (40, (8, 8))])
    assert f["active_seconds"] == 10 + 10


def test_a_job_that_never_sampled_records_no_load_or_active():
    TF.begin({"kind": "tl_render"})
    TF.observe_graph(_h3_r2v())
    f = TF.finish()
    assert "load_seconds" not in f and "active_seconds" not in f
    assert f["width"] == 1280


def test_remaining_is_silent_until_two_ticks_then_adds_the_tail():
    # A kind no other test has finished, so no measured tail replaces the default.
    TF.begin({"kind": "remaining_probe"})
    t0 = TF._local.t0
    TF.observe_tick((2, 20), now=t0 + 10)
    assert TF.remaining_seconds((2, 20), now=t0 + 10) is None
    TF.observe_tick((6, 20), now=t0 + 30)
    # 5 s/step x 14 steps left + the default tail.
    assert TF.remaining_seconds((6, 20), now=t0 + 30) == 70 + TF.TAIL_DEFAULT_S
    TF.finish()


def test_the_jobs_own_mode_outranks_the_graph_guess():
    TF.begin({"kind": "image_gen", "payload": {"mode": "edit"}})
    TF.observe_graph({"1": {"class_type": "EmptyLatentImage",
                            "inputs": {"width": 512, "height": 512}}})
    assert TF.finish()["mode"] == "edit"


def test_nothing_is_collected_outside_a_job():
    TF.finish()
    TF.observe_graph(_h3_r2v())
    TF.observe_tick((1, 20))
    assert TF.finish() == {}


def test_collections_are_per_thread():
    # The cpu/api/llm pool runs beside the gpu lane: one job's graph must not
    # be filed under another's timing.
    out = {}

    def job(name, w):
        TF.begin({"kind": name})
        TF.observe_graph(_h3_r2v(w=w))
        out[name] = TF.finish()

    a = threading.Thread(target=job, args=("a", 640))
    b = threading.Thread(target=job, args=("b", 1280))
    a.start(); b.start(); a.join(); b.join()
    assert out["a"]["width"] == 640 and out["b"]["width"] == 1280


def test_a_telemetry_hook_never_raises():
    TF.begin({"kind": "x"})
    TF.observe_tick(("not", "numbers"))
    TF.observe_tick((1,))
    TF.observe_graph(object())
    assert isinstance(TF.finish(), dict)


# ------------------------------------------------------ the row + insert ----
JOB = {"id": "j1", "kind": "master_pass", "model_id": "h3-pdd-local",
       "payload": {"block_id": "b1", "loras": [{"key": "combat"}]}}


def test_what_ran_outranks_what_was_asked():
    facts = {"width": 1280, "height": 704, "frames": 243, "steps": 8,
             "load_seconds": 41.0, "active_seconds": 180.0, "mp_frames": 219.0,
             "loras": 1, "mode": "r2v"}
    row, extra = sb.timing_row({**JOB, "payload": {"width": 999}}, 300,
                               frames=None, steps=None, facts=facts, gpu="g")
    assert (row["width"], row["height"], row["frames"], row["steps"]) == (1280, 704, 243, 8)
    assert row["load_seconds"] == 41.0
    assert extra["facts_source"] == "graph" and extra["mp_frames"] == 219.0


def test_the_shared_table_gets_counts_never_names():
    # job_timings is readable by every account; an adapter's NAME would say
    # what another account renders.
    row, extra = sb.timing_row(JOB, 300, facts={"loras": 1, "width": 1})
    assert "combat" not in json.dumps({**row, **extra})


def test_no_facts_means_the_legacy_row_alone():
    row, extra = sb.timing_row(JOB, 12.3456)
    assert extra == {} and row["wall_seconds"] == 12.35


def test_an_unapplied_migration_still_records_the_legacy_row(monkeypatch):
    sent = []

    def fake_insert(table, body):
        sent.append(dict(body))
        if "mp_frames" in body:
            raise RuntimeError("400 PGRST204 Could not find the 'mp_frames' column")
        return body

    monkeypatch.setattr(sb, "insert", fake_insert)
    monkeypatch.setattr(sb, "_timing_facts_off_until", [0.0])
    sb.record_timing(JOB, 10, facts={"width": 640, "height": 352, "mp_frames": 2.0})
    assert len(sent) == 2 and "mp_frames" not in sent[1] and sent[1]["width"] == 640
    # ...and it stops asking for a while rather than paying two requests a job.
    sent.clear()
    sb.record_timing(JOB, 10, facts={"width": 640, "mp_frames": 2.0})
    assert len(sent) == 1 and "mp_frames" not in sent[0]


def test_comfy_wait_feeds_ticks_even_without_an_on_tick(monkeypatch):
    import comfy

    ticks = iter([(1, 4), (4, 4)])
    monkeypatch.setattr(comfy, "sampling_progress", lambda: next(ticks, (4, 4)))
    monkeypatch.setattr(comfy.time, "sleep", lambda s: None)
    done = {"p1": {"status": {"completed": True}, "outputs": {"9": {}}}}

    class R:
        def __init__(self, body):
            self.body = body

        def read(self):
            return json.dumps(self.body).encode()

    calls = {"n": 0}

    def fake_urlopen(url, timeout=None):
        calls["n"] += 1
        return R(done if calls["n"] >= 2 else {})

    monkeypatch.setattr(comfy.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(comfy.json, "load", lambda r: json.loads(r.read()))
    TF.begin({"kind": "master_pass"})
    comfy.wait("p1", poll=0)
    f = TF.finish()
    assert "load_seconds" in f
