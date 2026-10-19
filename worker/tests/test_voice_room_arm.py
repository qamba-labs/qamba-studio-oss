"""The `voice_room` prompt arm (research/maestro2/audio-voice.md item #14): the
pod A/B lever for A10's sentence telling a timbre voice reference to sit in the
scene's room. Unset, the compile is exactly what it was — the arm only makes
both sides of the A/B reachable from `params.prompt_arms`."""
from test_h3_prompt import ROOFTOP, compile_fixture

VOICE = [{"slot": 1, "kind": "voice", "name": "Kira"}]
SENTENCE = ("Each voice from <Audio 1> keeps its timbre and delivery and sits in the space of "
            f"{ROOFTOP['name']}, at the distance and reflection of the shot.")


def _compile(**kw):
    return compile_fixture(audio_mode="native", lyrics=None, audio_refs=VOICE, **kw)


def test_unset_the_compile_is_unchanged():
    base = _compile()
    assert base["soundscape"].endswith(SENTENCE)
    assert _compile(arms={"voice_room": True}) == {**base, "arms": {"voice_room": True}}
    assert _compile(arms={"voice_room": None}) == base          # a None arm is no arm


def test_the_arm_without_the_room_sentence():
    off = _compile(arms={"voice_room": False})
    assert "keeps its timbre and delivery" not in off["soundscape"]
    assert off["arms"] == {"voice_room": False}                 # the stored prompt says which arm
    # everything else about the block compiles as before
    base = _compile()
    assert off["soundscape"] == base["soundscape"][:-len(SENTENCE)].rstrip()
    assert {k: v for k, v in off.items() if k not in ("soundscape", "arms")} == \
        {k: v for k, v in base.items() if k != "soundscape"}
