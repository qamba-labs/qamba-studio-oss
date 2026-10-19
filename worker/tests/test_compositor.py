"""The compositor's pure half: what a layer carries, and how the graph is laid.

The real-binary behaviour is `test_composite_ffmpeg.py`; these pin the rules
that decide the strings, so a regression names the rule it broke.
"""
import compositor


def test_a_layer_look_composes_transforms_the_way_the_base_lane_does():
    look = compositor.layer_look([
        {"op": "transform", "scale": 0.5, "rotate": 10, "tx": 20, "ty": -4, "opacity": 0.5},
        {"op": "flip", "dir": "h"},
        {"op": "transform", "scale": 2, "rotate": 5, "tx": 1, "opacity": 0.5},
    ], 4000)
    assert (look["scale"], look["rotate"], look["tx"], look["ty"]) == (1.0, 15.0, 21, -4)
    assert look["opacity"] == 0.25
    assert (look["fade_in"], look["fade_out"], look["fade_kind"]) == (0, 0, "alpha")


def test_a_fade_is_clamped_to_the_slot_like_the_sound_is():
    # 3s of ramps on a 2s clip are scaled down together, as mix.clip_fade does
    look = compositor.layer_look([{"op": "fade", "in_ms": 2000, "out_ms": 1000, "kind": "black"}],
                                 2000)
    assert (look["fade_in"], look["fade_out"], look["fade_kind"]) == (1333, 666, "black")


def test_the_chain_carries_only_what_the_layer_asks_for():
    plain = compositor.layer_chain("1:v", {"t_ms": 1500, "ms": 1000}, "ly0")
    assert plain == "[1:v]setpts=PTS-STARTPTS,format=yuva420p,setpts=PTS+1.500/TB[ly0]"
    full = compositor.layer_chain("2:v", {
        "t_ms": 0, "ms": 1000, "scale": 0.5, "rotate": 30, "hold_ms": 400, "ramp_ms": 300,
        "fade_in": 200, "fade_out": 250, "fade_kind": "alpha", "opacity": 0.6}, "ly1")
    order = ["format=yuva420p", "scale=", "rotate=", "tpad=", "fade=t=in:st=0.000:d=0.300",
             "fade=t=in:st=0.000:d=0.200", "fade=t=out:st=0.750:d=0.250", "lutyuv=a=", "setpts=PTS+0.000"]
    pos = [full.index(k) for k in order]
    assert pos == sorted(pos), full
    assert "c=none" in full, "a rotation opens transparent corners, not black ones"


def test_a_black_fade_darkens_the_layer_instead_of_revealing_the_lane_below():
    ch = compositor.layer_chain("1:v", {"t_ms": 0, "ms": 1000, "fade_in": 500,
                                        "fade_kind": "black"}, "ly")
    assert "fade=t=in:st=0.000:d=0.500:color=black" in ch and "alpha=1" not in ch


def test_layers_stack_bottom_first_and_each_overlays_the_last():
    layers = [{"file": "a.mp4", "t_ms": 0, "ms": 1000},
              {"file": "b.mp4", "t_ms": 500, "ms": 1000, "tx": 10, "ty": -3},
              {"file": "c.png", "t_ms": 0, "ms": 2000, "still": True}]
    args, parts, out = compositor.graph(layers, first_input=4, fps=24)
    assert args == ["-t", "1.000", "-i", "a.mp4", "-t", "1.000", "-i", "b.mp4",
                    "-loop", "1", "-framerate", "24", "-t", "2.000", "-i", "c.png"]
    assert parts[0].startswith("[4:v]") and parts[2].startswith("[5:v]") and parts[4].startswith("[6:v]")
    assert parts[1].startswith("[0:v][ly0]overlay=") and parts[1].endswith("[cv0]")
    assert parts[3].startswith("[cv0][ly1]overlay=x='(main_w-overlay_w)/2+(10)'")
    assert "enable='gte(t,0.500)*lt(t,1.500)'" in parts[3]
    assert out == "cv2"
    assert compositor.graph([], first_input=1) == ([], [], "0:v")


def test_a_dissolve_holds_the_clip_it_touches_on_its_own_lane():
    lane = [{"t_ms": 0, "ms": 1000}, {"t_ms": 1020, "ms": 500}, {"t_ms": 3000, "ms": 500}]
    assert compositor.held_before(lane, 1) == 0, "20ms is within a frame: they touch"
    assert compositor.held_before(lane, 2) is None, "across a gap the lane below shows"
    assert compositor.held_before(lane, 0) is None


def test_a_layer_s_sound_is_placed_on_its_own_input_and_its_lane_s_stem():
    from handlers import render
    v2 = {"id": "v2", "kind": "video", "muted": False, "solo": False, "gain_db": 0}
    muted = {**v2, "id": "v3", "muted": True}
    clip = {"ops": [{"op": "fade", "in_ms": 200}], "gain_db": -6}
    layers = [
        {"still": True, "file": "title.png", "t_ms": 0, "ms": 2000, "track": v2, "clip": {}},
        {"t_ms": 500, "ms": 1000, "track": v2, "clip": clip},
        {"t_ms": 0, "ms": 1000, "track": v2, "clip": {**clip, "audio_detached": True}},
        {"t_ms": 0, "ms": 1000, "track": muted, "clip": clip},
    ]
    parts, labels, roles = render._layer_audio(layers, [v2, muted], 3)
    # only the second layer is heard: a still has no sound (a title, ED-10),
    # detached sound is its audio lane's, and a muted lane is silent
    assert labels == ["[ova1]"] and roles == ["dialogue"]
    assert parts[0].startswith("[4:a]"), "layer n is input first_input + n, skips or not"
    assert "adelay=500|500" in parts[0] and "afade=t=in" in parts[0]
