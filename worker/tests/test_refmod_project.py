"""Global assets are not 'another project'. Twin of src/lib/refmods.ts."""
import refmods


def _picture(**over):
    base = {"id": "a", "kind": "image", "b2_key": "images/a.png", "width": 512, "height": 512,
            "project_id": "p1", "deleted_at": None}
    base.update(over)
    return base


def test_a_null_project_id_is_global_and_allowed():
    got = refmods.validate_sources([_picture(project_id=None)], project_id="p1")
    assert got["ok"], got["problems"]


def test_another_projects_picture_is_refused():
    got = refmods.validate_sources([_picture(project_id="other")], project_id="p1")
    assert not got["ok"]
    assert any("another project" in p for p in got["problems"])
