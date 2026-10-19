"""A panel is a still, so its action prose may not ask for a motion effect
(research/maestro2/references-storyboards.md §4.5).

71 of 1,946 planned beats say "motion blur", "speed lines", "the camera
shakes" or "a long exposure" in their ACTION. A panel handed that renders a
smeared or streaked frame, and the block stages the panel with its framing
intended. `still_action` removes those clauses from every panel dialect
(prose, the bracketed stack, the H3 envelope) and nowhere else: a video
prompt keeps "camera shake", which there is an instruction to the camera.
The browser twin is pinned by the panel golden (gen_panel_golden.py).
"""
import pytest

import h3_prompt as H
import image_prompt as IP


@pytest.mark.parametrize("text,want", [
    # an effect tail on a real action: the full stop moves back to the action
    ("Rei sprints across the roof, motion blur streaking behind her.",
     "Rei sprints across the roof."),
    # a sentence that was ONLY an effect goes whole; the next is untouched
    ("The train roars past; the camera shakes. Rei covers her ears.",
     "The train roars past. Rei covers her ears."),
    # an effect that opened its sentence: the clause after it now opens it
    ("Speed lines, a blur of neon, Rei dashes forward.",
     "A blur of neon, Rei dashes forward."),
    # one item in a list of render notes
    ("Dust rushes toward the camera… Strong cinematic motion blur, volumetric "
     "light rays, shallow depth of field.",
     "Dust rushes toward the camera… Volumetric light rays, shallow depth of field."),
    # every clause names an effect: only the effect words go
    ("Rei swings the staff with motion-blurred speed", "Rei swings the staff with speed"),
    # hyphenated and capitalised spellings
    ("A Long Exposure turns the traffic into ribbons; Camera-shake jolts the frame. "
     "Rei stumbles.", "Rei stumbles."),
    # no terminal punctuation: no stray comma is left behind
    ("Rei sprints across the roof, motion blur streaking behind her",
     "Rei sprints across the roof"),
])
def test_still_action_removes_the_clauses_that_ask_for_motion(text, want):
    assert IP.still_action(text) == want


@pytest.mark.parametrize("text", [
    "A blurry figure waits behind Rei in the rain.",      # depth of field, not an effect
    "The camera holds on Rei as the train passes.",       # the camera, but no shake
    "Rei traces the speed limit sign; lines of rain streak the glass.",
    "",
])
def test_an_action_that_names_no_effect_is_returned_untouched(text):
    assert IP.still_action(text) == text


SPEC = {"kind": "panel", "style": "anime", "camera": "a medium shot",
        "action": "Villian Rei phases through the spinning car, motion blur streaking behind her.",
        "cast": [{"name": "Villian Rei", "identity": "short black bob, red jacket"}],
        "location": {"name": "Flooded Street", "identity": "ankle-deep black water"}}


@pytest.mark.parametrize("family", ["openai", "krea2", "sensenova"])
def test_every_panel_dialect_strips_it(family):
    out = IP.compose(SPEC, family)
    assert "motion blur" not in out.lower()
    assert "phases through the spinning car" in out


def test_the_h3_panel_envelope_strips_it_too():
    spec = {**SPEC, "ref_subjects": [{"kind": "character", "name": "Villian Rei",
                                      "identity": "short black bob, red jacket"}]}
    out = IP.compose(spec, "h3")
    assert out.startswith("subject_definitions:")
    assert "motion blur" not in out.lower()


def test_a_video_prompt_keeps_camera_shake():
    """The strip is a PANEL rule: in a video block 'the camera shakes' is a real
    instruction and must reach H3."""
    beats = [{"action": "The train roars past and the camera shakes", "camera": "a wide shot",
              "start_ms": 0, "duration_ms": 4000, "cast_names": [], "meta": {"cast": []},
              "dialogue": []}]
    out = H.compile_block(render_ms=4500, warmup_ms=500, aspect="16:9", style="anime",
                          medium="film", beats=beats, cast=[], environment=None,
                          ref_slots=[], mode="r2v")
    assert "the camera shakes" in out["description"]
