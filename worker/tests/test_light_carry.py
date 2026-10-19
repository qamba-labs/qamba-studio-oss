"""A light that lands on a person does not cross a cut (EP01 v2 b19).

The preceding block's final action ended "…; Veil light slides across her face";
the next block's prompt carried it as "The preceding clip ended as …" beside a
style block that defines the Veil as "a translucent sheet of pale cyan hard
light", and the take opened on Mira with a glowing translucent band fixed over
her face for 4.5 s. Light that stays in the space is the scene's and is kept.
"""
import storyplan as S
from handlers import blocks as B

B19 = ("Mira hurries down the rusted switchback staircase toward the dark water, the bun still in "
       "her fist; Veil light slides across her face.")


def test_light_on_a_face_is_dropped_and_the_action_kept():
    assert S.unlit(B19) == ("Mira hurries down the rusted switchback staircase toward the dark "
                            "water, the bun still in her fist")


def test_the_other_light_on_person_shapes_in_the_episode_are_dropped():
    assert S.unlit("Mira looks up; blue-white light falls across the siblings’ faces.") == "Mira looks up"
    assert S.unlit("The tram-boat slows, algae light moving across the seated siblings") == \
        "The tram-boat slows"
    assert S.unlit("Neon reflections ripple over his cheek as he waits") == "he waits"


def test_light_that_stays_in_the_space_is_kept_verbatim():
    for keep in ("technicians hurry between consoles as lightning flares in the tall windows.",
                 "White warning lights switch to amber one after another; the wall holds.",
                 "Mira shields her eyes from the light",           # a person-led action
                 "Mira and Jonah sit quietly as the dawn light reaches the rooftop.",
                 "Adaeze’s hologram fractures into pale-blue light",
                 "Kessler staggers, arms shuddering in the blue-white light."):
        assert S.unlit(keep) == keep, keep


def test_nothing_to_drop_returns_the_text_untouched():
    assert S.unlit("") == ""
    assert S.unlit(None) == ""


def _pred(monkeypatch, action, dialogue=None):
    monkeypatch.setattr(B, "_load_block", lambda i: {"beat_ids": ["p1"]})
    monkeypatch.setattr(B.sb, "get", lambda path, *a, **k: [
        {"action": action, "dialogue": dialogue or []}])
    return {"chain_from_block_id": "x"}


def test_the_closing_sentence_carries_the_action_without_the_light(monkeypatch):
    block = _pred(monkeypatch, B19)
    for mention in (True, False):
        out = B._prev_closing(block, mention_line=mention)
        assert out.startswith("Mira hurries down the rusted switchback staircase")
        assert "Veil light" not in out and "her face" not in out
