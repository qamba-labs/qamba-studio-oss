"""Trunk-keyed `style_loras` values.

An adapter trained on H3's table AdaLN layout needs one converted file per
checkpoint trunk on the pod's full layout (`scripts/convert_h3_adaln_lora.py`),
so a `style_loras` value may be `{"fl2va": file, "ref2va": file}`. These pin
that `lora_stack` picks by mode and refuses a crossed pairing, and that every
existing value shape still resolves. (The closed build also tests the patch
that wrote such values into its pod map; that map is not part of this build.)
"""
import os
import sys

import pytest

os.environ.setdefault("MODEL_TIER", "aws")
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("WORKFLOWS_DIR", os.path.join(ROOT, "workflows"))

import resolve as R  # noqa: E402


def test_a_trunk_keyed_value_is_picked_by_mode():
    m = {"style_loras": {"gx": {"fl2va": "gx.fl.safetensors", "ref2va": "gx.ref.safetensors"}}}
    assert R.lora_stack(m, ["gx"], "t2v") == [("gx.fl.safetensors", 1.0)]
    assert R.lora_stack(m, ["gx"], "i2v") == [("gx.fl.safetensors", 1.0)]
    assert R.lora_stack(m, [{"key": "gx", "strength": 0.4}], "r2v") == [("gx.ref.safetensors", 0.4)]


def test_a_trunk_keyed_value_never_falls_back_to_the_other_trunk():
    m = {"style_loras": {"gx": {"fl2va": "gx.fl.safetensors"}}}
    with pytest.raises(R.ResolveError, match="no file for the ref2va"):
        R.lora_stack(m, ["gx"], "r2v")
    with pytest.raises(R.ResolveError, match="named no mode"):
        R.lora_stack(m, ["gx"])


def test_a_trunk_keyed_multi_file_value_keeps_its_recipe():
    m = {"style_loras": {"hp": {"fl2va": [{"file": "a.fl", "strength": 1.0},
                                          {"file": "b.fl", "strength": 0.35}],
                                "ref2va": "c.ref"}}}
    assert R.lora_stack(m, [{"key": "hp", "strength": 0.5}], "t2v") == [("a.fl", 0.5), ("b.fl", 0.175)]
    assert R.lora_stack(m, ["hp"], "r2v") == [("c.ref", 1.0)]


def test_every_existing_value_shape_still_resolves_without_a_mode():
    m = {"style_loras": {"one": "one.safetensors",
                         "pair": [{"file": "p1", "strength": 1.0}, {"file": "p2", "strength": 0.35}]}}
    assert R.lora_stack(m, ["one", "pair"]) == [("one.safetensors", 1.0), ("p1", 1.0), ("p2", 0.35)]
    assert R.lora_stack(m, ["hub.safetensors"]) == [("hub.safetensors", 1.0)]


def test_lora_entry_files_flattens_every_shape():
    assert R.lora_entry_files("a") == ["a"]
    assert R.lora_entry_files([{"file": "a"}, "b"]) == ["a", "b"]
    assert sorted(R.lora_entry_files({"fl2va": "a", "ref2va": [{"file": "b"}]})) == ["a", "b"]


def test_the_render_time_check_is_desktop_auto_and_pod_warn(monkeypatch):
    monkeypatch.delenv("QAMBA_ADALN_CONVERT", raising=False)
    monkeypatch.setattr(R, "TIER", "desktop")
    assert R.adaln_policy() == "auto"
    monkeypatch.setattr(R, "TIER", "aws")
    assert R.adaln_policy() == "warn"
    monkeypatch.setenv("QAMBA_ADALN_CONVERT", "off")
    assert R.adaln_policy() == "off"
