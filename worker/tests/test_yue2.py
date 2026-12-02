"""YuE2 (COSTU-59): the score, the graph, the local-only rule, the provenance.

Every failure here is silent in production. A score the native validator
would refuse renders something else (or dies minutes into a GPU job); a sung
note left in the `Vocal` voice is a vocal in an underscore cue; a local-only
model the cloud renders anyway is a licence breach that looks like a feature;
a render whose asset forgets its score is a cue nobody can revise.
"""
import json
import os

import pytest

import cue_sheet as CS
import graphs
import handlers.music as M
import yue2_abc_tools as T
import yue2_score as Y

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MOTIF = "A8B8z16|D8F8z16|"
YUE2 = {"family": "yue2", "checkpoint": "yue2_3b_int8_convrot.safetensors",
        "checkpoint_sha256": "96fe", "steps": 32, "cfg": 1.0, "sampler": "dpm_2",
        "scheduler": "sgm_uniform", "max_seconds": 360, "local_only": True,
        "license": "CC BY-NC 4.0", "hf": {"repo": "Comfy-Org/YuE2"}}

SUNG = """X:1
T:
M:4/4
L:1/32
Q:1/4=90
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:Dm
% verse
V: Vocal
"Dm"D8F8A8d8|"Bb"B8-B8A16|
V: Ins
Z2|
% chorus
V: Vocal
"Gm"G16B16|"A7"^c32|
V: Ins
d8c8B8A8|A32|
"""


# ------------------------------------------------------------------ score ---

@pytest.mark.parametrize("text,code", [("D minor", "Dm"), ("Dm", "Dm"), ("d min", "Dm"),
                                       ("F# major", "F#"), ("Bb", "Bb"), ("bb minor", "Bbm")])
def test_keys_become_the_validators_own_codes(text, code):
    assert Y.key_code(text) == code


def test_an_unknown_key_is_refused_in_words():
    with pytest.raises(Y.ScoreError, match="key"):
        Y.key_code("H dorian")


def test_a_composed_cue_parses_sings_nothing_and_covers_its_window():
    r = Y.compose_cue(key="D minor", bpm=72, window_ms=42600, intensity=2,
                      purpose="A low, slowly pulsing warning grows into dread, without resolving.",
                      motif_abc=MOTIF)
    rep = Y.check(r["abc"])
    assert rep["vocal_notes"] == 0 and rep["ins_notes"] > 0
    assert rep["nominal_ms"] >= 42600 and rep["nominal_ms"] - 42600 < 3334   # one 72-BPM bar
    assert r["max_duration_s"] * 1000 > rep["nominal_ms"]                    # never cuts the end
    assert r["resolves"] is False and r["motif_at"] == []                   # "without resolving"
    assert r["lyrics"].splitlines() == ["[intro]", "[verse]", "[outro]"]


def test_the_theme_is_restated_note_for_note_where_the_composer_asks():
    calm = Y.compose_cue(window_ms=100000, intensity=1, motif_abc=MOTIF,
                         purpose="Silence until the last line, then answer with the bare "
                                 "two-note motif on low piano.")
    firm = Y.compose_cue(window_ms=60000, intensity=4, motif_abc=MOTIF,
                         purpose="let the two-note motif become firm")
    assert calm["motif_at"] and len(firm["motif_at"]) == 2
    assert calm["motif_at"][0] >= calm["bars"] - 3                           # at the end
    for r in (calm, firm):
        ins = T.parse_abc(r["abc"]).voices["Ins"].notes
        motif_pitches = [p for _, p, _ in T.parse_abc(Y._render_score(
            "Dm", 72, 4, [("verse", '"Dm"z32', b) for b in MOTIF.strip("|").split("|")]
        )).voices["Ins"].notes]
        seq = [p for _, p, _ in ins]
        assert any(seq[i:i + 4] == motif_pitches for i in range(len(seq)))


def test_an_octave_shift_keeps_the_same_notes_an_octave_down():
    assert Y.shift_octave("A8B8z16", -1) == "A,8B,8z16"
    assert Y.shift_octave("c'4d4", -1) == "c4D4"
    assert Y.shift_octave("^C,8", 1) == "^C8"


def test_the_minor_dominant_is_spelled_with_the_raised_seventh():
    assert Y.chord_name("Dm", "V") == "A"
    assert Y.chord_name("Dm", "Vsus") == "A7sus4"
    assert Y.chord_name("Dm", "VI") == "Bb"
    r = Y.compose_cue(window_ms=20000, intensity=3, purpose="grief and loss")
    chords = [c for _, c in T.parse_abc(r["abc"]).voices["Vocal"].chords]
    assert "A" in chords
    # over the dominant the line plays C-sharp (MIDI 61/73), never the key's C natural
    ins = T.parse_abc(r["abc"]).voices["Ins"].notes
    assert any(p % 12 == 1 for _, p, _ in ins) and not any(p % 12 == 0 for _, p, _ in ins)


def test_silencing_a_sung_score_keeps_its_harmony_and_its_instrumental_theme():
    quiet = Y.silence_vocal(SUNG)
    a, b = T.parse_abc(SUNG), T.parse_abc(quiet)
    assert b.voices["Vocal"].notes == [] and a.voices["Vocal"].notes
    assert b.voices["Vocal"].chords == a.voices["Vocal"].chords
    assert b.voices["Ins"].notes == a.voices["Ins"].notes
    assert Y.check(quiet)["nominal_ms"] == Y.check(SUNG)["nominal_ms"]


def test_a_reharmonisation_passes_the_theme_contract_and_a_new_melody_does_not():
    rehar = SUNG.replace('"Gm"G16B16', '"Eb"G16B16')
    assert Y.compare_theme(SUNG, rehar)["match"]
    new = SUNG.replace("d8c8B8A8", "d8c8B8G8")
    assert not Y.compare_theme(SUNG, new)["match"]


def test_a_score_the_validator_refuses_is_refused_in_its_words():
    with pytest.raises(Y.ScoreError, match="native"):
        Y.check(SUNG.replace('"Gm"', '"Gmaj9"'))


@pytest.mark.parametrize("ms", [1000, 8000, 31300, 125000])
def test_every_window_gets_whole_bars_and_the_semantic_floor(ms):
    r = Y.compose_cue(window_ms=ms, intensity=3)
    assert r["bars"] >= Y.MIN_BARS
    assert r["max_duration_s"] >= 8.0


# ------------------------------------------------------------------ graph ---

def test_the_graph_renders_the_score_and_sizes_the_latent_from_what_the_model_made():
    b = graphs.yue2_graph(YUE2, style="instrumental film underscore", lyrics="[verse]",
                          abc=SUNG, seed=7, max_duration=12.34)
    g = b["graph"]
    assert g["1"]["class_type"] == "CheckpointLoaderSimple"
    assert g["1"]["inputs"]["ckpt_name"] == YUE2["checkpoint"]
    m = g["2"]["inputs"]
    assert g["2"]["class_type"] == "YuE2GenerateMusic" and m["abc"] == SUNG
    assert m["clip"] == ["1", 1] and m["max_duration"] == 12.34 and m["seed"] == 7
    assert g["4"]["inputs"]["seconds"] == ["2", 1]                  # the model's own length
    assert g["5"]["inputs"]["sampler_name"] == "dpm_2"
    assert g["5"]["inputs"]["scheduler"] == "sgm_uniform"
    assert g["9"]["inputs"]["vae"] == ["1", 2]                      # VAE rides the checkpoint
    assert g[b["seconds_node"]]["inputs"]["source"] == ["2", 1]
    assert b["outputs"] == ["10"]


def test_a_young_node_signature_is_fitted_not_guessed():
    spec = {"input": {"required": {k: ["STRING"] for k in
                                   ("clip", "style", "lyrics", "abc", "seed", "mode",
                                    "max_duration", "temperature", "top_p", "top_k",
                                    "repetition_penalty")}}}
    g = graphs.yue2_graph(YUE2, style="s", abc="", cfg_scale=1.5,
                          node_spec={"YuE2GenerateMusic": spec})["graph"]
    assert "cfg_scale" not in g["2"]["inputs"]      # an older core has no such input


def test_the_plan_graph_hands_back_text():
    b = graphs.yue2_plan_graph(YUE2, style="s", lyrics="[verse]", seed=3)
    assert b["graph"]["2"]["class_type"] == "YuE2GenerateABC"
    assert b["graph"][b["text_node"]]["class_type"] == "PreviewAny"


# ------------------------------------------------------ local-only rule ---

def test_the_cloud_refuses_a_local_only_model_and_the_desktop_does_not():
    assert "your own machine" in M.local_only_refusal(YUE2, {}, tier="aws")
    assert M.local_only_refusal(YUE2, {}, tier="desktop") is None
    assert M.local_only_refusal(YUE2, {"local_only_override": M.LOCAL_ONLY_OVERRIDE},
                                tier="aws") is None
    assert "your own machine" in M.local_only_refusal(YUE2, {"local_only_override": "yes"},
                                                      tier="aws")
    assert M.local_only_refusal({"family": "acestep"}, {}, tier="aws") is None


@pytest.fixture
def rec(monkeypatch):
    calls = {"fetched": []}
    monkeypatch.setattr(M, "_peek_entry", lambda key: YUE2)
    monkeypatch.setattr(M.R, "TIER", "aws")

    def music_model(key):
        calls["fetched"].append(key)
        return YUE2
    monkeypatch.setattr(M.R, "music_model", music_model)
    monkeypatch.setattr(M, "_node_spec", lambda *n: {})
    monkeypatch.setattr(M.comfy, "submit", lambda g: "pid-1")
    monkeypatch.setattr(M.comfy, "wait", lambda pid, **kw: {"10": {}, "11": {"text": ["41.2"]}})
    monkeypatch.setattr(M.comfy, "fetch_output", lambda o, n, dest: "x.mp3")
    monkeypatch.setattr(M, "make_tick", lambda job: None)
    monkeypatch.setattr(M.media, "b2_put", lambda *a, **k: None)
    monkeypatch.setattr(M.media, "probe", lambda p: {"bytes": 1, "duration_ms": 41200})
    for f in ("job_patch", "job_progress", "job_done", "insert"):
        monkeypatch.setattr(M.sb, f, lambda *a, **k: None)

    def register(*a, **k):
        calls["asset"] = k
        return {"id": "a1"}
    monkeypatch.setattr(M.sb, "register_asset", register)
    monkeypatch.setattr(M.os, "remove", lambda p: None)
    return calls


def test_a_cloud_job_is_refused_before_a_single_byte_is_fetched(rec):
    with pytest.raises(ValueError, match="your own machine"):
        M.handle_music_gen({"id": "j1", "payload": {"prompt": "x", "model_key": "yue2-3b",
                                                    "abc": SUNG}})
    assert rec["fetched"] == []


def test_the_owners_recorded_decision_renders_and_the_asset_carries_the_score(rec):
    r = Y.compose_cue(window_ms=40000, intensity=2, motif_abc=MOTIF)
    M.handle_music_gen({"id": "j1", "payload": {
        "prompt": "instrumental film underscore", "model_key": "yue2-3b",
        "instrumental": True, "abc": r["abc"], "abc_source": "composed",
        "local_only_override": M.LOCAL_ONLY_OVERRIDE, "seed": 5}})
    meta = rec["asset"]["meta"]
    assert meta["family"] == "yue2" and meta["abc"] == r["abc"]
    assert meta["abc_sha256"] == Y.check(r["abc"])["sha256"]
    assert meta["abc_source"] == "composed" and meta["score"]["vocal_notes"] == 0
    assert meta["local_only"] is True
    assert meta["local_only_override"] == M.LOCAL_ONLY_OVERRIDE
    assert meta["generated_ms"] == 41200 and meta["truncated"] is False
    assert meta["checkpoint"] == YUE2["checkpoint"] and meta["license"]
    assert meta["lyrics"] == r["lyrics"]


def test_an_instrumental_job_given_a_sung_score_silences_it_first(rec):
    M.handle_music_gen({"id": "j1", "payload": {
        "prompt": "x", "model_key": "yue2-3b", "instrumental": True, "abc": SUNG,
        "local_only_override": M.LOCAL_ONLY_OVERRIDE}})
    meta = rec["asset"]["meta"]
    assert meta["score"]["vocal_notes"] == 0 and meta["abc_source"] == "supplied+silenced"


def test_a_hit_cap_is_recorded_as_a_cut_ending(rec, monkeypatch):
    r = Y.compose_cue(window_ms=20000, intensity=3)
    monkeypatch.setattr(M.comfy, "wait", lambda pid, **kw: {
        "10": {}, "11": {"text": [str(r["max_duration_s"])]}})
    M.handle_music_gen({"id": "j1", "payload": {
        "prompt": "x", "model_key": "yue2-3b", "abc": r["abc"], "instrumental": True,
        "local_only_override": M.LOCAL_ONLY_OVERRIDE}})
    assert rec["asset"]["meta"]["truncated"] is True


# ---------------------------------------------------------------- cue sheet ---

def _sheet():
    theme = {"id": "main", "key": "D minor", "bpm": 72, "idiom": "restrained orchestral drama",
             "instrumentation": ["felted upright piano", "bowed cello"],
             "motif_abc": MOTIF, "motif_chords": ["Gm", "Bb"]}
    cue = {"id": "mu-A", "kind": "music", "backend": "yue2", "status": "planned",
           "intensity": 1, "theme_id": "main", "start_ms": 0, "end_ms": 30000,
           "purpose": "then answer with the bare two-note motif", "transition": "ring_out"}
    return {"themes": [theme], "cues": [cue]}, cue


def test_a_yue2_cue_renders_on_the_cloud_and_is_composed_either_way():
    # Licensed for the studio cloud since 2026-10-20 (it was local-only before).
    sheet, cue = _sheet()
    cloud, why = CS.cue_job(sheet, cue, storyboard_id="sb")
    assert cloud is not None and cloud["lane"] == "gpu", why
    assert "local_only_override" not in cloud["payload"]
    row, _ = CS.cue_job(sheet, cue, storyboard_id="sb", local_ok=True)
    p = row["payload"]
    assert row["kind"] == "music_gen" and p["model_key"] == "yue2-3b"
    assert Y.check(p["abc"])["vocal_notes"] == 0 and p["abc_source"] == "composed"
    assert p["prompt"].startswith("instrumental film underscore")
    assert "vocal" not in p["prompt"].lower() and "sing" not in p["prompt"].lower()
    assert p["lyrics"].startswith("[intro]") and "local_only_override" not in p


def test_a_cues_own_score_wins_and_the_override_travels():
    sheet, cue = _sheet()
    cue = dict(cue, abc=SUNG)
    row, _ = CS.cue_job(sheet, cue, storyboard_id="sb", override=M.LOCAL_ONLY_OVERRIDE)
    p = row["payload"]
    assert p["abc"] == SUNG and p["abc_source"] == "cue"
    assert p["local_only_override"] == M.LOCAL_ONLY_OVERRIDE


def test_a_render_pass_includes_yue2_on_the_cloud_and_on_the_desktop():
    sheet, _ = _sheet()
    assert [t["id"] for t in CS.render_plan(sheet)["cues"]] == ["mu-A"]
    assert [t["id"] for t in CS.render_plan(sheet, local_ok=True)["cues"]] == ["mu-A"]


def test_a_local_only_backend_is_still_skipped_off_the_desktop(monkeypatch):
    # The switch outlives YuE2: the next model whose licence keeps it off the
    # cloud sets `local_only` and is held back exactly as YuE2 was.
    sheet, _ = _sheet()
    monkeypatch.setitem(CS.BACKENDS, "yue2", dict(CS.BACKENDS["yue2"], local_only=True))
    plan = CS.render_plan(sheet)
    assert plan["cues"] == [] and "your own machine" in plan["skipped"][0]["why"]
    assert [t["id"] for t in CS.render_plan(sheet, local_ok=True)["cues"]] == ["mu-A"]


# ---------------------------------------------------------------- wiring ---

def test_the_model_map_marks_both_entries_local_only_and_pins_their_files():
    # The studio this build was forked from holds a commercial licence for
    # YuE2 and offers it on its cloud. That licence is the studio's, not this
    # build's users', so here the weights keep their own terms and the entries
    # stay marked for your own machine.
    mm = json.load(open(os.path.join(ROOT, "infra", "model_map.full.json")))["full"]["music_models"]
    for key in ("yue2-3b", "yue2-3b-bf16"):
        e = mm[key]
        assert e["family"] == "yue2" and e["local_only"] is True
        assert len(e["checkpoint_sha256"]) == 64 and e["hf"]["revision"]


def test_the_vendored_validator_is_upstreams_file_unmodified():
    src = open(os.path.join(ROOT, "worker", "yue2_abc_tools.py")).read()
    body = src.split("#\n", 1)[1] if src.startswith("# VENDORED") else src
    lines = src.splitlines()
    start = next(i for i, l in enumerate(lines) if l.startswith("#!/usr/bin/env python3"))
    import hashlib
    digest = hashlib.sha256(("\n".join(lines[start:]) + "\n").encode()).hexdigest()
    assert digest == "ea04b922dacebec7ad257a2f8d83bdb5dfecb7a23110c1a3121c5c41c313930e", body[:0]
    assert os.path.exists(os.path.join(ROOT, "worker", "yue2_abc_tools.LICENSE"))


# --------------------------------------------------------------- director ---

def _director(monkeypatch):
    import director_tools as D
    rows = []
    monkeypatch.setattr(D.sb, "insert", lambda t, r: rows.append(r) or {"id": "job1", **r})
    return D, rows


def test_the_studio_directors_twin_queues_yue2_on_the_pod(monkeypatch):
    D, rows = _director(monkeypatch)
    monkeypatch.setenv("MODEL_TIER", "aws")
    out = D.execute("generate_music", {"prompt": "x", "model_key": "yue2-3b"},
                    {"project_id": "p", "episode_id": "e"})
    assert "error" not in out and rows[0]["lane"] == "gpu"
    assert rows[0]["payload"]["model_key"] == "yue2-3b"
    assert "local_only_override" not in rows[0]["payload"]


def test_the_director_hands_yue2_its_score_and_lineage(monkeypatch):
    D, rows = _director(monkeypatch)
    monkeypatch.setenv("MODEL_TIER", "desktop")          # the user's own machine
    out = D.execute("generate_music", {"prompt": "instrumental film underscore",
                                       "model_key": "yue2-3b", "abc": SUNG,
                                       "revision_of": "a0", "revision_note": "reharmonise",
                                       "mode": "full"},
                    {"project_id": "p", "episode_id": "e"})
    p = rows[0]["payload"]
    # The funnel names the job before inserting it (_insert_job), and the
    # database keeps a supplied id — so the tool reports THAT id.
    assert out["job_id"] == rows[-1]["id"] and "warning" not in out
    assert p["abc"] == SUNG and p["abc_source"] == "director"
    assert p["revision_of"] == "a0" and p["model_key"] == "yue2-3b"
    assert "local_only_override" not in p          # a chat can never grant the override


def test_the_director_drops_a_score_for_a_model_that_cannot_read_one(monkeypatch):
    D, rows = _director(monkeypatch)
    out = D.execute("generate_music", {"prompt": "x", "model_key": "acestep-1.5", "abc": SUNG},
                    {"project_id": "p", "episode_id": "e"})
    assert "abc" not in rows[0]["payload"] and "score" in out["warning"]


def test_a_revision_records_whether_the_theme_survived(rec, monkeypatch):
    rehar = SUNG.replace('"Gm"G16B16', '"Eb"G16B16')
    monkeypatch.setattr(M.sb, "get", lambda path: [{"meta": {"abc": SUNG}}])
    M.handle_music_gen({"id": "j1", "payload": {
        "prompt": "x", "model_key": "yue2-3b", "abc": rehar, "revision_of": "a0",
        "revision_note": "reharmonise the chorus", "instrumental": True,
        "local_only_override": M.LOCAL_ONLY_OVERRIDE}})
    meta = rec["asset"]["meta"]
    assert meta["revision_of"] == "a0" and meta["theme_check"]["match"] is True
    new_tune = SUNG.replace("d8c8B8A8", "d8c8B8G8")
    M.handle_music_gen({"id": "j2", "payload": {
        "prompt": "x", "model_key": "yue2-3b", "abc": new_tune, "revision_of": "a0",
        "instrumental": True, "local_only_override": M.LOCAL_ONLY_OVERRIDE}})
    assert rec["asset"]["meta"]["theme_check"]["match"] is False


def test_off_mode_renders_without_a_score_and_says_so(rec):
    M.handle_music_gen({"id": "j1", "payload": {
        "prompt": "x", "model_key": "yue2-3b", "mode": "off", "instrumental": True,
        "duration_ms": 30000, "local_only_override": M.LOCAL_ONLY_OVERRIDE}})
    meta = rec["asset"]["meta"]
    assert meta["abc"] is None and meta["abc_source"] == "none" and meta["score"] is None
    assert meta["lyrics"] == "[instrumental]"


def test_a_bass_line_steps_to_the_next_chord_instead_of_leaping_a_seventh():
    # i -> VII in D minor is D3 -> C3 (down a tone), never D3 -> C4
    for code, romans in (("Dm", ("ii", "III", "iv", "V", "VI", "VII")),
                         ("C", ("ii", "iii", "IV", "V", "vi", "vii")),
                         ("Am", ("ii", "III", "iv", "V", "VI", "VII"))):
        tonic = Y._midi(Y._chord_tones(code, "i" if code.endswith("m") else "I", 3)[0])
        for roman in romans:
            root = Y._midi(Y._chord_tones(code, roman, 3)[0])
            assert -5 <= root - tonic <= 5, (code, roman, root - tonic)
    assert Y._chord_tones("Dm", "V", 3) == (("A", 2, 0), ("C", 3, 1), ("E", 3, 0))


def test_a_desktop_yue2_cue_render_is_queued_for_the_desktop_not_the_pod():
    import cue_sheet as CS
    sheet = {"themes": [{"id": "main", "key": "D minor", "bpm": 72}],
             "cues": [{"id": "mu-1", "kind": "music", "status": "planned", "backend": "yue2",
                       "theme_id": "main", "intensity": 3, "start_ms": 0, "end_ms": 20000,
                       "purpose": "a quiet pulse"}]}
    cue = sheet["cues"][0]
    here, _ = CS.cue_job(sheet, cue, storyboard_id="sb", local_ok=True)
    assert here["lane"] == "local"
    pod, _ = CS.cue_job(sheet, cue, storyboard_id="sb",
                        override=__import__("handlers.music", fromlist=["x"]).LOCAL_ONLY_OVERRIDE)
    assert pod["lane"] == "gpu"                    # the owner's override renders on the pod
    ace, _ = CS.cue_job(sheet, dict(cue, backend="ace-step"), storyboard_id="sb", local_ok=True)
    assert ace["lane"] == "gpu"                    # only a local-preferring backend moves
    cloud, _ = CS.cue_job(sheet, cue, storyboard_id="sb")
    assert cloud["lane"] == "gpu"                  # no desktop: the studio pod renders it


def test_a_cue_rerendered_from_its_own_score_is_a_revision_of_its_current_render():
    import cue_sheet as CS
    sheet = {"themes": [{"id": "main", "key": "D minor", "bpm": 72}],
             "cues": [{"id": "mu-1", "kind": "music", "status": "rendered", "backend": "yue2",
                       "theme_id": "main", "intensity": 3, "start_ms": 0, "end_ms": 20000,
                       "asset_id": "a-old", "abc": Y.silence_vocal(SUNG),
                       "history": [{"at": "t", "by": "director", "changed": ["abc"]}]}]}
    row, _ = CS.cue_job(sheet, sheet["cues"][0], storyboard_id="sb", local_ok=True)
    p = row["payload"]
    assert p["abc_source"] == "cue" and p["revision_of"] == "a-old"
    assert p["revision_note"] == "cue mu-1: its own score (edited by director)"
    composed = dict(sheet["cues"][0], abc=None)             # a composed score revises nothing
    row, _ = CS.cue_job(sheet, composed, storyboard_id="sb", local_ok=True)
    assert "revision_of" not in row["payload"]
