"""voice_design: request bodies are checked before ElevenLabs sees them."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import pytest  # noqa: E402

import voice_design as VD  # noqa: E402

DESC = "Native English, Southern British. Woman in her late 20s. Good audio quality. Persona: upbeat home coach."
TEXT = "Okay, ten minutes, one mat, that's all we need today. [laughs] I know, I know, you're tired. So am I. Let's just start slow and see how it feels, yeah?"


def test_design_body_defaults_to_ttv_v3_and_keeps_text():
    b = VD.design_body({"voice_description": DESC, "text": TEXT, "seed": 7, "guidance_scale": 30})
    assert b["model_id"] == "eleven_ttv_v3" and b["text"] == TEXT and b["seed"] == 7 and b["guidance_scale"] == 30
    assert "auto_generate_text" not in b


def test_design_body_without_text_asks_elevenlabs_to_write_one():
    assert VD.design_body({"voice_description": DESC})["auto_generate_text"] is True


@pytest.mark.parametrize("payload,needle", [
    ({}, "voice_description"),
    ({"voice_description": DESC, "text": "too short"}, "100–1000"),
    ({"voice_description": DESC, "model_id": "eleven_v4"}, "unknown design model"),
    ({"voice_description": DESC, "loudness": 3}, "outside"),
    ({"voice_description": DESC, "model_id": "eleven_multilingual_ttv_v2", "prompt_strength": .5}, "eleven_ttv_v3"),
    ({"voice_description": "x" * 1001}, "at most"),
])
def test_design_body_refuses_what_elevenlabs_would(payload, needle):
    with pytest.raises(VD.DesignError, match=needle):
        VD.design_body(payload)


def test_save_body_needs_the_preview_and_drops_it_from_the_others():
    b = VD.save_body({"generated_voice_id": "g1", "voice_name": "Kai", "voice_description": DESC,
                      "played_not_selected_voice_ids": ["g1", "g2", "g3"], "labels": {"creator": "kai"}})
    assert b["played_not_selected_voice_ids"] == ["g2", "g3"] and b["labels"] == {"creator": "kai"}
    with pytest.raises(VD.DesignError):
        VD.save_body({"generated_voice_id": "g1"})


def test_the_kind_is_dispatched():
    from handlers import resolve_handler
    from handlers.voice_design import handle_voice_design
    assert resolve_handler({"kind": "voice_design"}) is handle_voice_design
