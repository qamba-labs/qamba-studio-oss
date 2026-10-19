"""A restore on a cut delivered above its own size renders at the delivery frame.

Without it the restore enlarges only as far as the timeline's frame, the body
render fits it there, and the final encode lanczos-scales the flattened master
up to the delivery size — the restore's detail resampled away and replaced by
lanczos's (render_output.render_canvas cites the measurements). Pinned: which
renders move, that nothing else does, that a moved canvas makes the final
encode a no-resize (and still a stream copy at the default spec), that a
transform's frame-pixel offsets follow the canvas while a crop's source-pixel
window does not, and that the escape hatch restores the old frame.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import render_output as RO  # noqa: E402
from handlers import render  # noqa: E402

#: The same cases src/lib/renderOutput.test.ts asserts against renderCanvas.
CASES = [
    # (resolution, w, h, restore) -> canvas
    ((1080, 1280, 720, True), (1920, 1080)),
    ((1080, 1280, 704, True), (1964, 1080)),
    ((2160, 1280, 704, True), (3928, 2160)),
    ((1080, 720, 1280, True), (1080, 1920)),
    ((1080, 1280, 720, False), (1280, 720)),
    ((None, 1280, 720, True), (1280, 720)),
    ((720, 1280, 720, True), (1280, 720)),
    ((540, 1280, 720, True), (1280, 720)),
]


@pytest.mark.parametrize("args,want", CASES)
def test_render_canvas(args, want):
    res, w, h, restore = args
    assert RO.render_canvas(RO.normalize({"resolution": res}), w, h, restore) == want


@pytest.mark.parametrize("args,want", [c for c in CASES if c[0][3] and c[0][0]
                                       and c[0][0] > min(c[0][1], c[0][2])])
def test_a_moved_canvas_is_already_the_delivered_frame(args, want):
    res, w, h, _ = args
    spec = RO.normalize({"resolution": res})
    # before: the final encode resized the master up
    assert RO.out_size(spec, w, h) != (w, h)
    # after: the clips are rendered at the delivered frame, so it resizes nothing
    assert RO.out_size(spec, *want) == want
    # and the default spec still takes the stream-copy path
    assert RO.can_copy_video(spec, *want)


@pytest.fixture
def quiet(monkeypatch):
    logs = []
    monkeypatch.setattr(render, "log", lambda m: logs.append(m))
    return logs


TL = {"id": "t", "width": 1280, "height": 720, "fps": 24}


def _clips():
    moved = {"id": "a", "ops": [
        {"op": "transform", "tx": 100, "ty": -40, "scale": 1.2, "rotate": 5},
        {"op": "crop", "x": 10, "y": 20, "w": 640, "h": 360}]}
    still = {"id": "b", "ops": [{"op": "flip", "axis": "h"}]}
    layer = {"id": "c", "ops": [{"op": "transform", "tx": -64, "ty": 0, "opacity": 0.5}]}
    return [moved, still], [({"id": "v2", "kind": "video"}, [layer])]


def test_no_restore_leaves_every_object_untouched(quiet):
    clips, upper = _clips()
    out = render._delivery_canvas(TL, clips, upper, [{"grain": True}, {}, {}],
                                  {"resolution": 1080})
    assert out[0] is TL and out[1] is clips and out[2] is upper
    assert not quiet


def test_a_delivery_at_or_below_the_timeline_is_untouched(quiet):
    clips, upper = _clips()
    for res in (None, 540, 720):
        out = render._delivery_canvas(TL, clips, upper, [{"upscale": True}],
                                      {"resolution": res})
        assert out[0] is TL and out[1] is clips and out[2] is upper


def test_the_canvas_moves_and_frame_offsets_follow_it(quiet):
    clips, upper = _clips()
    tl2, clips2, upper2 = render._delivery_canvas(
        TL, clips, upper, [{"upscale": True}, {}, {}], {"resolution": 1080})
    assert (tl2["width"], tl2["height"]) == (1920, 1080)
    assert tl2["canvas_from"] == [1280, 720]
    assert tl2["id"] == "t" and tl2["fps"] == 24
    # the row is never written — the caller's dict is not mutated
    assert (TL["width"], TL["height"]) == (1280, 720) and "canvas_from" not in TL
    # a transform's tx/ty are frame pixels: scaled with the frame, x1.5 here
    xf = clips2[0]["ops"][0]
    assert (xf["tx"], xf["ty"]) == (150, -60)
    # scale and rotation are relative — unchanged
    assert (xf["scale"], xf["rotate"]) == (1.2, 5)
    # a crop is in the SOURCE's pixels — the same object, not moved
    assert clips2[0]["ops"][1] is clips[0]["ops"][1]
    # a clip with nothing to scale is the same object
    assert clips2[1] is clips[1]
    # the caller's clip is not mutated
    assert clips[0]["ops"][0]["tx"] == 100
    # upper lanes: same track, offsets scaled, opacity untouched
    track, lane = upper2[0]
    assert track is upper[0][0]
    assert lane[0]["ops"][0] == {"op": "transform", "tx": -96, "ty": 0, "opacity": 0.5}
    assert any("1920x1080" in m for m in quiet)


def test_a_restore_on_an_upper_lane_alone_moves_the_canvas(quiet):
    clips, upper = _clips()
    tl2, _, _ = render._delivery_canvas(
        TL, clips, upper, [{}, {}, {"ltx_refine": True}], {"resolution": 1440})
    assert (tl2["width"], tl2["height"]) == (2560, 1440)


def test_the_offsets_land_where_the_editor_put_them(quiet):
    # A vertical cut: the short edge is the WIDTH, and the factor comes off it.
    tl = {"id": "t", "width": 720, "height": 1280, "fps": 24}
    clips = [{"id": "a", "ops": [{"op": "transform", "tx": 30, "ty": 90}]}]
    tl2, clips2, _ = render._delivery_canvas(tl, clips, [], [{"upscale": True}],
                                             {"resolution": 1080})
    assert (tl2["width"], tl2["height"]) == (1080, 1920)
    assert (clips2[0]["ops"][0]["tx"], clips2[0]["ops"][0]["ty"]) == (45, 135)


def test_the_escape_hatch_keeps_the_timelines_frame(quiet, monkeypatch):
    monkeypatch.setattr(render, "CANVAS_FOLLOWS_DELIVERY", False)
    clips, upper = _clips()
    out = render._delivery_canvas(TL, clips, upper, [{"upscale": True}],
                                  {"resolution": 1080})
    assert out[0] is TL and out[1] is clips and out[2] is upper
    assert any("POST_CANVAS_FOLLOWS_DELIVERY=0" in m for m in quiet)


def test_the_canvas_re_keys_only_the_clips_it_moves():
    # op_hash keys on the frame, so a moved canvas is a new entry — and a render
    # that does not move keeps every key it had.
    asset = {"b2_key": "blocks/b1.mp4"}
    clip = {"in_ms": 0, "out_ms": 4000, "ops": []}
    at_tl = render.op_hash(asset, clip, 24, 1280, 720, {"upscale": True})
    at_canvas = render.op_hash(asset, clip, 24, 1920, 1080, {"upscale": True})
    assert at_tl != at_canvas


def test_the_call_site_passes_every_lane_s_chain():
    src = open(render.__file__).read()
    start = src.index("def handle_tl_render(")
    body = src[start:src.index("\ndef ", start + 1)]
    call = body[body.index("_delivery_canvas("):]
    call = call[:call.index("payload.get(\"output\"))")]
    assert "chains +" in call and "upper_chains" in call
    # after the chains are resolved and before any clip is rendered
    assert body.index("_delivery_canvas(") > body.index("upper_chains = ")
    assert body.index("_delivery_canvas(") < body.index("render_clip_with_post(")
