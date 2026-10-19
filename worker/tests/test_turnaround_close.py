"""A staged turnaround is described as ONE person and closes the grid (FMT 24).

Every Undertow block staged one to three six-view turnarounds, and b48/b83 cut
to one as a literal insert; the terminal no-grid close fired for boards and
coverage sheets only (research/maestro2/references-storyboards.md §4.1)."""
import h3_prompt as H

CAST = [{"name": "Jonah Okafor", "identity_line": "a tall man in a slicker"}]
GRID = "The target video is ordinary full-frame footage."


def _compile(role, mode="r2v"):
    beats = [{"start_ms": 0, "duration_ms": 4000, "camera": "a medium shot",
              "action": "Jonah coils the rope.", "cast_names": ["Jonah Okafor"],
              "dialogue": []}]
    return H.compile_block(
        render_ms=4000, warmup_ms=0, aspect="16:9", style="cinematic", medium="film",
        beats=beats, cast=CAST, environment=None, mode=mode,
        ref_slots=[{"kind": "character", "name": "Jonah Okafor", "slot": 1, "role": role}])


def test_a_turnaround_is_one_person_and_closes_the_grid():
    out = _compile("turnaround")
    assert "<Picture 1> shows one person from several angles" in out["subject_definitions"]
    assert GRID in out["description"]


def test_a_single_view_sheet_changes_nothing():
    out = _compile("full_body")
    assert "several angles" not in out["subject_definitions"]
    assert GRID not in out["description"]
