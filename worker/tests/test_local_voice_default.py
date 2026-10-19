"""A local voice engine is the dialogue default, and PARKED is not ABSENT.

The pod parks every local engine before each gpu-lane job, so "answering" is
false most of the time for an engine that is installed and fine. Asking only
that made ElevenLabs the de facto default for any plan that ran after a
render: measured 2026-09-23 on Undertow, all ten characters cast on
ElevenLabs library voices with Breeze and Qwen3-TTS both installed — and the
library's five female voices against six speaking women put two characters on
one voice. A local engine designs every voice from the writer's description,
so it cannot run out."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import dialogue_synth as DS  # noqa: E402
import voice_engines as ENG  # noqa: E402


def _box(monkeypatch, *, serving=(), installed=(), starts=(), el=True):
    """Fake a box: which engines answer, which are configured, and which a
    start actually brings up. Records every start attempt."""
    tried = []
    monkeypatch.delenv("DIALOGUE_PROVIDER", raising=False)
    if el:
        monkeypatch.setenv("ELEVENLABS_API_KEY", "k")
    else:
        monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    monkeypatch.setattr(ENG, "serving", lambda n: n in serving)
    monkeypatch.setattr(ENG, "available", lambda: [n for n in ENG.ENGINES if n in serving])
    monkeypatch.setattr(ENG, "installed", lambda n: n in installed or n in serving)
    monkeypatch.setattr(ENG, "installed_engines",
                        lambda: [n for n in ENG.ENGINES if n in installed or n in serving])

    def bring_up(n, log=print):
        tried.append(n)
        return n in serving or n in starts
    monkeypatch.setattr(ENG, "bring_up", bring_up)
    return tried


def test_a_parked_engine_is_still_the_default(monkeypatch):
    _box(monkeypatch, installed=("breeze", "qwen"))
    assert DS.provider_default() == "breeze"
    _box(monkeypatch, installed=("qwen",))
    assert DS.provider_default() == "qwen"


def test_elevenlabs_is_the_default_only_with_no_local_engine(monkeypatch):
    _box(monkeypatch)
    assert DS.provider_default() == "elevenlabs"


def test_the_box_setting_still_wins(monkeypatch):
    _box(monkeypatch, installed=("breeze",))
    monkeypatch.setenv("DIALOGUE_PROVIDER", "elevenlabs")
    assert DS.provider_default() == "elevenlabs"


def test_a_parked_engine_is_started_rather_than_skipped(monkeypatch):
    tried = _box(monkeypatch, installed=("breeze", "qwen"), starts=("breeze",))
    prov, why = DS.resolve_provider("breeze", log=lambda *_: None)
    assert prov == "breeze" and "parked" in why
    assert tried == ["breeze"]


def test_an_answering_engine_is_not_restarted(monkeypatch):
    tried = _box(monkeypatch, serving=("breeze",))
    assert DS.resolve_provider("breeze", log=lambda *_: None) == ("breeze", None)
    assert tried == []


def test_the_default_resolves_to_a_started_local_engine(monkeypatch):
    _box(monkeypatch, installed=("breeze", "qwen"), starts=("breeze",))
    prov, _ = DS.resolve_provider(None, log=lambda *_: None)
    assert prov == "breeze"


def test_a_start_that_fails_falls_to_the_other_local_engine_first(monkeypatch):
    tried = _box(monkeypatch, installed=("breeze", "qwen"), starts=("qwen",))
    prov, why = DS.resolve_provider("breeze", log=lambda *_: None)
    assert prov == "qwen" and "breeze was asked for" in why and "qwen" in why
    assert tried == ["breeze", "qwen"]


def test_elevenlabs_only_when_no_local_engine_comes_up_and_it_says_so(monkeypatch):
    _box(monkeypatch, installed=("breeze", "qwen"))
    prov, why = DS.resolve_provider("breeze", log=lambda *_: None)
    assert prov == "elevenlabs" and "ElevenLabs" in why and "breeze was asked for" in why


def test_elevenlabs_without_a_key_starts_a_local_engine(monkeypatch):
    _box(monkeypatch, installed=("qwen",), starts=("qwen",), el=False)
    prov, why = DS.resolve_provider("elevenlabs", log=lambda *_: None)
    assert prov == "qwen" and "ELEVENLABS_API_KEY" in why


def test_bring_up_never_raises(monkeypatch):
    class Boom:
        @staticmethod
        def enabled():
            return True

        @staticmethod
        def health():
            return None

        @staticmethod
        def ensure_up(log=print):
            raise RuntimeError("could not start the unit")
    monkeypatch.setattr(ENG, "engine", lambda n: Boom)
    seen = []
    assert ENG.bring_up("breeze", log=seen.append) is False
    assert seen and "could not bring it up" in seen[0]


def test_installed_means_configured_even_while_parked(monkeypatch):
    class Parked:
        @staticmethod
        def enabled():
            return True

        @staticmethod
        def health():
            return None
    monkeypatch.setattr(ENG, "engine", lambda n: Parked)
    assert ENG.installed("breeze") is True
    assert ENG.serving("breeze") is False

    def broken(n):
        raise ImportError("no such module")
    monkeypatch.setattr(ENG, "engine", broken)
    assert ENG.installed("breeze") is False


def test_the_plan_passes_its_own_log():
    """The start is minutes on a cold page cache; it has to show in the job's
    own log, not in a print the journal files under nothing."""
    src = (Path(__file__).parent.parent / "llm.py").read_text()
    assert "DS.resolve_provider(want, log=log)" in src
