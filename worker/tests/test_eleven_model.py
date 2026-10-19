"""ElevenLabs model selection for `tts` jobs (HELM STU-408: Eleven v4 with v3 rollback).

A job that names a model gets that model or fails: ElevenLabs's own history is
read back and a mismatch is refused, because a v4 request that quietly came
back as v3 is the substitution this field exists to stop. A job that names no
model takes exactly the pre-v4 path (v3), so the episode planner, clones and
exchanges are unchanged, and every cached v3 line clip keeps its key.
"""
import hashlib
import json

import pytest

import dialogue_synth as ds
import handlers.tts as T


def test_v3_line_keys_are_unchanged_and_v4_keys_differ():
    old = hashlib.sha1(b"eleven_v3|EXAV|Hello there.").hexdigest()[:16]
    assert ds.line_key("EXAV", "Hello there.") == old
    assert ds.line_key("EXAV", "Hello there.", model_id="eleven_v3") == old
    assert ds.line_key("EXAV", "Hello there.", model_id="eleven_v4") != old


def test_model_names_are_checked_never_defaulted_silently():
    assert ds.el_model(None) == "eleven_v3"
    assert ds.el_model("eleven_v4") == "eleven_v4"
    with pytest.raises(ValueError, match="unknown ElevenLabs model"):
        ds.el_model("eleven_multilingual_v2")


def test_voice_settings_are_limited_to_documented_controls():
    assert ds.el_settings({"stability": 0.4, "similarity_boost": 0.8, "speed": 0.95}) == {"stability": 0.4, "similarity_boost": 0.8, "speed": 0.95}
    with pytest.raises(ValueError, match="not supported"):
        ds.el_settings({"style": 0.3})          # v4: can_use_style=false
    with pytest.raises(ValueError, match="outside"):
        ds.el_settings({"speed": 1.5})


def test_spoken_words_ignore_performance_tags():
    assert ds.spoken_words("[curious] Wait... you've actually never heard this one?") == ds.spoken_words("Wait, you've actually never heard this one?")
    assert ds.spoken_words("[laughs] Okay.") != ds.spoken_words("Okay, fine.")


class _Resp:
    def __init__(self, body, headers):
        self._b, self.headers = body, headers

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_synth_call_sends_model_settings_and_context_and_reads_cost(monkeypatch):
    sent = []
    monkeypatch.setenv("ELEVENLABS_API_KEY", "k")

    def urlopen(req, timeout=0):
        sent.append(json.loads(req.data))
        return _Resp(b"mp3", {"request-id": "r1", "history-item-id": "h1", "character-cost": "4"})

    monkeypatch.setattr(ds.urllib.request, "urlopen", urlopen)
    out = ds.synth_call("V", "This one's for the walk home.", "eleven_v4", voice_settings={"stability": 0.4},
                        previous_text="Okay, last one.", next_text="Put it on.", seed=7)
    assert sent[0] == {"text": "This one's for the walk home.", "model_id": "eleven_v4", "voice_settings": {"stability": 0.4},
                       "previous_text": "Okay, last one.", "next_text": "Put it on.", "seed": 7}
    assert out == {"data": b"mp3", "model": "eleven_v4", "request_id": "r1", "history_item_id": "h1", "credits": 4}


def test_v3_refuses_context_before_any_request(monkeypatch):
    monkeypatch.setattr(ds.urllib.request, "urlopen", lambda *a, **k: pytest.fail("no request expected"))
    with pytest.raises(ValueError, match="eleven_v3 rejects them"):
        ds.synth_call("V", "Hi.", "eleven_v3", previous_text="Before.")


@pytest.fixture
def job_env(monkeypatch):
    calls = {"costs": [], "synth_call": []}
    monkeypatch.setenv("ELEVENLABS_API_KEY", "k")
    monkeypatch.setattr(T.genmedia, "_mp3_duration", lambda d: 2.0)
    monkeypatch.setattr(T.media, "b2_put", lambda *a, **k: None)
    for name in ("job_progress", "job_done", "insert", "patch"):
        monkeypatch.setattr(T.sb, name, lambda *a, **k: None)
    monkeypatch.setattr(T.sb, "get", lambda q: [])
    monkeypatch.setattr(T.os, "remove", lambda p: None)
    monkeypatch.setattr(T, "open", lambda *a, **k: _Sink(), raising=False)
    monkeypatch.setattr(T.sb, "register_asset", lambda *a, **k: calls.__setitem__("asset", k) or {"id": "a1"})
    monkeypatch.setattr(T.sb, "record_cost", lambda job, usd, cat, **k: calls["costs"].append((usd, cat, k)))
    monkeypatch.setattr(ds, "_synth", lambda *a, **k: pytest.fail("a job that names a model must not take the legacy call"))

    def sc(voice, speech, model, **kw):
        calls["synth_call"].append((voice, speech, model, kw))
        return {"data": b"mp3", "model": model, "request_id": "r1", "history_item_id": "h1", "credits": 5}

    monkeypatch.setattr(ds, "synth_call", sc)
    return calls


class _Sink:
    def write(self, *_):
        return None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _job(**payload):
    return {"id": "j1", "project_id": "p1", "payload": {"provider": "elevenlabs", "strict_provider": True, "el_voice_id": "V", "text": "Okay, that was better than I expected.", **payload}}


def test_a_v4_job_records_model_verification_and_cost(job_env, monkeypatch):
    monkeypatch.setattr(ds, "verify_model", lambda hid, want: (True, "eleven_v4", None))
    T.handle_tts(_job(el_model="eleven_v4", speech_text="[laughs] Okay, that was better than I expected.", voice_settings={"stability": 0.45}))
    voice, speech, model, kw = job_env["synth_call"][0]
    assert (voice, speech, model) == ("V", "[laughs] Okay, that was better than I expected.", "eleven_v4")
    meta = job_env["asset"]["meta"]
    assert meta["line"] == "Okay, that was better than I expected."       # captions read the words, never the tags
    assert meta["model"] == "eleven_v4" and meta["model_verified"] is True and meta["model_reported"] == "eleven_v4"
    assert meta["el_credits"] == 5 and meta["voice_settings"] == {"stability": 0.45}
    usd, cat, k = job_env["costs"][0]
    assert cat == "api_generation" and k["quantity"] == 5 and k["provider"] == "elevenlabs:eleven_v4" and usd == pytest.approx(5 * 0.00003)


def test_a_substituted_model_is_refused(job_env, monkeypatch):
    monkeypatch.setattr(ds, "verify_model", lambda hid, want: (False, "eleven_v3", None))
    with pytest.raises(ValueError, match="reports eleven_v3 made this clip, not the requested eleven_v4"):
        T.handle_tts(_job(el_model="eleven_v4"))
    assert "asset" not in job_env


def test_tags_may_not_change_the_words(job_env):
    with pytest.raises(ValueError, match="same words"):
        T.handle_tts(_job(el_model="eleven_v4", speech_text="[laughs] Okay, that was worse than I expected."))


def test_an_explicit_v3_rollback_is_recorded_as_v3(job_env, monkeypatch):
    monkeypatch.setattr(ds, "verify_model", lambda hid, want: (True, "eleven_v3", None))
    T.handle_tts(_job(el_model="eleven_v3"))
    assert job_env["synth_call"][0][2] == "eleven_v3"
    assert job_env["asset"]["meta"]["model"] == "eleven_v3"


def test_history_is_retried_while_it_settles(monkeypatch):
    import urllib.error
    monkeypatch.setenv("ELEVENLABS_API_KEY", "k")
    calls = []

    def urlopen(req, timeout=0):
        calls.append(req.full_url)
        if len(calls) < 3:
            raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, None)
        return _Resp(b'{"model_id": "eleven_v4"}', {})

    monkeypatch.setattr(ds.urllib.request, "urlopen", urlopen)
    assert ds.verify_model("h1", "eleven_v4", wait=0) == (True, "eleven_v4", None)
    assert len(calls) == 3
