"""A6 / OWNER_DECISIONS_v2 item 5: numeric onsets for a line H3 performs itself,
behind a default-off block flag."""
import dialogue_synth as DS
import h3_prompt as H

CAST = [{"name": "Priya Nair", "identity_line": "a woman in a grey hoodie"}]


def _beats(lines, final=True):
    b = {"action": "Priya leans on the counter", "camera": "a medium shot", "start_ms": 0,
         "duration_ms": 6000, "cast_names": ["Priya Nair"], "meta": {"cast": ["Priya Nair"]},
         "positions": {}, "dialogue": [{"speaker": "Priya Nair", "line": l} for l in lines]}
    return [b]


def _desc(**kw):
    return H.compile_block(render_ms=6500, warmup_ms=500, aspect="16:9", style="live action",
                           medium="film", beats=_beats(["We close at nine.", "Every night."]),
                           cast=CAST, environment={"name": "shop"}, mode="t2v",
                           ref_slots=[], **kw)["description"]


def test_off_by_default_the_compile_is_unchanged():
    assert "seconds into the shot" not in _desc()
    assert "speaking immediately as the shot begins" in _desc()


def test_on_each_native_line_gets_its_window_on_the_render_clock():
    d = _desc(native_onsets=True)
    # "We close at nine." is 4 words = 2.0 s at 2 words/s, from the 0.7 s lead,
    # plus shot 1's 0.5 s warmup
    assert "beginning about 1.2 seconds into the shot and finishing the complete line by about 3.2" in d
    # the second starts after the first and a 0.5 s breath
    assert "beginning about 3.7 seconds into the shot" in d
    assert "speaking immediately as the shot begins" not in d


def test_the_estimate_uses_the_measured_paths_lead_and_gap():
    assert H._ONSET_LEAD_MS == DS.SHOT_LEAD_MS and H._ONSET_GAP_MS == DS.LINE_GAP_MS


def test_the_flag_rides_the_block():
    import pathlib
    from handlers import blocks as B
    assert "native_onsets" in B._BLOCK_FLAGS
    src = pathlib.Path(B.__file__).read_text(encoding="utf-8")
    assert 'native_onsets=bool(params.get("native_onsets"))' in src
