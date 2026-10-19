"""The animatic's plan, captions and ffmpeg arguments — pure, no binary.

What these pin is what would be silent if it broke: a caption under the wrong
picture, a preview a frame longer at every cut, a binned panel rendered as if
it were live, a silent animatic that does not say why.
"""
import re

import animatic as A


def _scene(i, env=None, slug=None):
    return {"id": f"s{i}", "idx": i, "slug": slug or f"SCENE_{i}", "environment_id": env}


def _beat(sid, i, ms, meta=None, dialogue=None, action="she waits"):
    return {"id": f"{sid}b{i}", "scene_id": sid, "idx": i, "duration_ms": ms,
            "meta": meta or {}, "dialogue": dialogue or [], "action": action}


IMG = lambda aid: {"id": aid, "kind": "image", "b2_key": f"stills/{aid}.png"}  # noqa: E731


def _fixture():
    scenes = [_scene(1, env="env1"), _scene(0)]          # deliberately out of order
    beats = {
        "s0": [_beat("s0", 1, 2500, {"panel_asset_id": "p2"},
                     [{"speaker": "Rei", "line": "Not yet."}]),
               _beat("s0", 0, 3100, {"still_asset_id": "st1", "panel_asset_id": "p1"})],
        "s1": [_beat("s1", 0, 4033, {}), _beat("s1", 1, 1967, {"panel_asset_id": "gone"})],
    }
    assets = {"st1": IMG("st1"), "p1": IMG("p1"), "p2": IMG("p2"),
              "gone": {**IMG("gone"), "deleted_at": "2026-09-01T00:00:00Z"}}
    plates = {"env1": IMG("plate1")}
    return scenes, beats, assets, plates


def test_segment_durations_sum_exactly_to_the_beats():
    scenes, beats, assets, plates = _fixture()
    plan = A.animatic_plan(scenes, beats, assets, plates)
    total = sum(b["duration_ms"] for bl in beats.values() for b in bl)
    assert sum(s["duration_ms"] for s in plan["segments"]) == total == plan["total_ms"]
    assert sum(s["frames"] for s in plan["segments"]) == plan["frames"] == A.frame_at(total)


def test_beats_follow_scene_idx_then_beat_idx_never_the_input_order():
    scenes, beats, assets, plates = _fixture()
    plan = A.animatic_plan(scenes, beats, assets, plates)
    assert [s["beat_id"] for s in plan["segments"]] == ["s0b0", "s0b1", "s1b0", "s1b1"]
    assert [s["ref"] for s in plan["segments"]] == ["S1 b1", "S1 b2", "S2 b1", "S2 b2"]
    # t0 is the storyboard's own clock — the one the spine's spans are on.
    assert [s["t0_ms"] for s in plan["segments"]] == [0, 3100, 5600, 9633]


def test_every_cut_lands_within_half_a_frame_of_the_plan():
    # Rounding each segment's OWN length accumulates; rounding each END on the
    # whole clock cannot. 60 beats of an awkward length would drift ~1.3s.
    scenes = [_scene(0)]
    beats = {"s0": [_beat("s0", i, 1021) for i in range(60)]}
    plan = A.animatic_plan(scenes, beats)
    frame_ms = 1000 / A.FPS
    f = 0
    for seg in plan["segments"]:
        f += seg["frames"]
        end_ms = seg["t0_ms"] + seg["duration_ms"]
        assert abs(f * frame_ms - end_ms) <= frame_ms / 2 + 1e-9


def test_the_picture_chain_still_then_panel_then_plate_then_card():
    scenes, beats, assets, plates = _fixture()
    got = {s["beat_id"]: s["visual"]["kind"]
           for s in A.animatic_plan(scenes, beats, assets, plates)["segments"]}
    assert got["s0b0"] == "still", "a user's own still outranks the drawn panel"
    assert got["s0b1"] == "panel"
    assert got["s1b0"] == "plate", "no picture of its own: the location's master"
    assert got["s1b1"] == "plate", "a BINNED panel is not a picture to show"
    # No plate either: a card carrying the slug and the action.
    plan = A.animatic_plan(scenes, beats, assets, {})
    card = [s for s in plan["segments"] if s["beat_id"] == "s1b0"][0]
    assert card["visual"]["kind"] == "card" and card["visual"]["asset_id"] is None
    assert "SCENE_1" in card["card"]["title"] and card["card"]["text"] == "she waits"


def test_a_non_image_asset_is_not_shown_as_one():
    scenes = [_scene(0)]
    beats = {"s0": [_beat("s0", 0, 1000, {"panel_asset_id": "v"})]}
    assets = {"v": {"id": "v", "kind": "video", "b2_key": "x/take.mp4"}}
    assert A.animatic_plan(scenes, beats, assets)["segments"][0]["visual"]["kind"] == "card"


def test_missing_visuals_names_every_beat_without_a_still_or_panel():
    scenes, beats, assets, plates = _fixture()
    plan = A.animatic_plan(scenes, beats, assets, plates)
    assert [(m["ref"], m["used"]) for m in plan["missing_visuals"]] == \
        [("S2 b1", "plate"), ("S2 b2", "plate")]


def test_motion_alternates_on_pictures_and_holds_on_cards():
    scenes = [_scene(0)]
    beats = {"s0": [_beat("s0", 0, 1000, {"panel_asset_id": "a"}),
                    _beat("s0", 1, 1000),
                    _beat("s0", 2, 1000, {"panel_asset_id": "b"}),
                    _beat("s0", 3, 1000, {"panel_asset_id": "c"})]}
    assets = {k: IMG(k) for k in "abc"}
    motions = [s["motion"] for s in A.animatic_plan(scenes, beats, assets)["segments"]]
    assert motions == ["push_in", "hold", "pull_out", "push_in"]


def test_a_plan_with_nothing_drawn_and_nothing_voiced_is_still_valid():
    scenes = [_scene(0), _scene(1)]
    beats = {"s0": [_beat("s0", 0, 2000, dialogue=[{"speaker": "Rei", "line": "Go."}])],
             "s1": [_beat("s1", 0, 3000)]}
    plan = A.animatic_plan(scenes, beats)
    assert plan["total_ms"] == 5000
    assert all(s["visual"]["kind"] == "card" for s in plan["segments"])
    cues = A.planned_cues(plan)
    assert [(c["start_ms"], c["text"]) for c in cues] == [(0, "Go.")]


# ------------------------------------------------------------- captions ---
SPINE_LINES = [
    {"speaker": "Priya", "line": "It's a trumpet.", "beat_id": "b1", "t0_ms": 5690, "t1_ms": 7010},
    {"speaker": "Dennis", "line": "It's a bell, operationally.", "beat_id": "b0",
     "t0_ms": 1250, "t1_ms": 3877},
]


def _parse_srt(text):
    blocks = [b for b in text.strip().split("\n\n") if b.strip()]
    out = []
    for b in blocks:
        n, stamp, body = b.split("\n", 2)
        m = re.fullmatch(r"(\d\d):(\d\d):(\d\d),(\d{3}) --> (\d\d):(\d\d):(\d\d),(\d{3})", stamp)
        assert m, stamp
        g = [int(x) for x in m.groups()]
        out.append((int(n), ((g[0] * 60 + g[1]) * 60 + g[2]) * 1000 + g[3],
                    ((g[4] * 60 + g[5]) * 60 + g[6]) * 1000 + g[7], body))
    return out


def test_every_caption_cue_is_its_spine_span():
    cues = A.caption_cues(SPINE_LINES)
    assert [(c["start_ms"], c["end_ms"]) for c in cues] == [(1250, 3877), (5690, 7010)]
    parsed = _parse_srt(A.srt(cues))
    assert [(p[1], p[2]) for p in parsed] == [(1250, 3877), (5690, 7010)]
    assert [p[0] for p in parsed] == [1, 2]
    assert parsed[0][3] == "Dennis: It's a bell, operationally."


def test_webvtt_carries_the_same_spans_and_names_the_voice():
    text = A.vtt(A.caption_cues(SPINE_LINES))
    assert text.startswith("WEBVTT\n")
    assert "00:00:01.250 --> 00:00:03.877\n<v Dennis>It's a bell, operationally." in text
    assert "00:00:05.690 --> 00:00:07.010" in text


def test_an_empty_or_inverted_line_is_not_a_cue():
    assert A.caption_cues([{"line": "", "t0_ms": 0, "t1_ms": 10},
                           {"line": "x", "t0_ms": 50, "t1_ms": 50}]) == []


def test_stamps_carry_hours():
    assert A._stamp(3_723_004, ",") == "01:02:03,004"


# ------------------------------------------------------------------ ffmpeg ---
def test_segment_args_render_exactly_the_planned_frames():
    args = A.segment_args("in.png", "out.mp4", frames=61, motion="push_in")
    vf = args[args.index("-vf") + 1]
    assert "d=61" in vf and "s=1280x720" in vf and "fps=24" in vf
    assert args[args.index("-frames:v") + 1] == "61"
    assert "scale=2560:1440" in vf, "the zoom samples a 2x picture, or it shimmers"


def test_zoom_expressions_run_the_right_way():
    assert A.zoom_expr("push_in", 25) == "1+0.080000*on/24"
    assert A.zoom_expr("pull_out", 25) == "1.080000-0.080000*on/24"
    assert A.zoom_expr("hold", 25) == "1"
    assert A.zoom_expr("push_in", 1) == "1+0.080000*on/1", "no division by zero on one frame"


def test_every_segment_is_encoded_the_same_way():
    # The concat demuxer joins the segments with `-c copy` only if they agree.
    a = A.segment_args("a.png", "a.mp4", frames=10, motion="push_in")
    b = A.blank_args("b.mp4", frames=10)
    enc = A.encode_args()
    assert a[-len(enc) - 1:-1] == enc and b[-len(enc) - 1:-1] == enc


def test_the_subtitles_filter_takes_a_plain_name_only():
    assert A.subtitles_filter("captions.srt") == "subtitles=filename=captions.srt"
    for bad in ("C:\\tmp\\c.srt", "/tmp/c.srt", "a b.srt", "x'y.srt"):
        try:
            A.subtitles_filter(bad)
        except ValueError:
            continue
        raise AssertionError(f"{bad!r} was accepted")


def test_the_concat_list_escapes_quotes():
    assert A.concat_list(["seg_00001.mp4", "it's.mp4"]) == \
        "file 'seg_00001.mp4'\nfile 'it'\\''s.mp4'\n"


# ------------------------------------------------------------- pacing ---
def test_the_pacing_report_lists_every_scene_and_the_total():
    scenes, beats, assets, plates = _fixture()
    plan = A.animatic_plan(scenes, beats, assets, plates)
    text = A.pacing_report(plan)
    assert "SCENE_0" in text and "SCENE_1" in text
    assert "total 0:11.6 · 4 shots · 2 scenes" in text
    s0 = plan["scenes"][0]
    assert (s0["ref"], s0["shots"], s0["lines"], s0["words"], s0["pictures"]) == \
        ("S1", 2, 1, 2, 2)
    with_speech = A.pacing_report(plan, lines=[{"t0_ms": 0, "t1_ms": 2800}])
    assert "speech" in with_speech and " 50%" in with_speech
