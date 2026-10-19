"""Dialogue-aware ducking as AUTOMATION (COSTU-59).

`cue_sheet.duck_automation` writes a `tracks.automation` curve that dips a
lane under speech. It has to be a curve both mix engines already play the same
way (worker/mix.py and src/lib/mix.ts are pinned twins), so the tests read it
back through the RENDER's own reader, `mix.gain_at_ms`, rather than trusting
the point list.
"""
import random

import cue_sheet as CS
import mix


def gain(points, t):
    return mix.gain_at_ms(points, t, fallback_db=0.0)


def strictly_increasing(points):
    return all(points[i]["t_ms"] < points[i + 1]["t_ms"] for i in range(len(points) - 1))


def test_the_defaults_are_the_spec():
    assert CS.DUCK["depth_db"] == 10.0 and CS.DUCK["ambience_depth_db"] == 6.0
    assert CS.DUCK["attack_ms"] == 120 and CS.DUCK["release_ms"] == 400
    assert CS.DUCK["merge_gap_ms"] == 250 and CS.DUCK["hold_ms"] == 0


def test_one_window_dips_by_depth_and_rests_at_zero():
    pts = CS.duck_automation([{"t0_ms": 2000, "t1_ms": 5000}])
    assert strictly_increasing(pts)
    assert pts == [{"t_ms": 1880, "gain_db": 0.0}, {"t_ms": 2000, "gain_db": -10.0},
                   {"t_ms": 5000, "gain_db": -10.0}, {"t_ms": 5400, "gain_db": 0.0}]
    assert gain(pts, 0) == 0.0 and gain(pts, 1880) == 0.0
    assert gain(pts, 3500) == -10.0
    assert gain(pts, 5400) == 0.0 and gain(pts, 60000) == 0.0
    # half way down the attack, half way back up the release
    assert abs(gain(pts, 1940) - -5.0) < 1e-9 and abs(gain(pts, 5200) - -5.0) < 1e-9


def test_depth_is_a_dip_whichever_sign_it_is_given_in():
    a = CS.duck_automation([{"t0_ms": 1000, "t1_ms": 2000}], depth_db=-6)
    b = CS.duck_automation([{"t0_ms": 1000, "t1_ms": 2000}], depth_db=6)
    assert a == b and min(p["gain_db"] for p in a) == -6.0


def test_overlapping_and_touching_windows_merge_into_one_dip():
    over = CS.duck_automation([{"t0_ms": 1000, "t1_ms": 3000},
                               {"t0_ms": 2500, "t1_ms": 4000}])
    touch = CS.duck_automation([{"t0_ms": 1000, "t1_ms": 3000},
                                {"t0_ms": 3000, "t1_ms": 4000}])
    for pts in (over, touch):
        assert len(pts) == 4 and strictly_increasing(pts)
        assert [p["t_ms"] for p in pts] == [880, 1000, 4000, 4400]


def test_a_gap_under_the_merge_gap_or_the_ramps_is_held_down():
    # 300ms apart: over the 250ms merge gap, but a 120ms attack + 400ms release
    # would cross — so it is held down rather than pumping back up
    pts = CS.duck_automation([{"t0_ms": 1000, "t1_ms": 2000},
                              {"t0_ms": 2300, "t1_ms": 3000}])
    assert len(pts) == 4 and gain(pts, 2150) == -10.0
    # well apart: two separate dips, back at 0 dB between them
    two = CS.duck_automation([{"t0_ms": 1000, "t1_ms": 2000},
                              {"t0_ms": 4000, "t1_ms": 5000}])
    assert len(two) == 8 and strictly_increasing(two)
    assert gain(two, 3000) == 0.0


def test_the_merge_gap_is_a_real_knob():
    w = [{"t0_ms": 1000, "t1_ms": 2000}, {"t0_ms": 3000, "t1_ms": 4000}]
    assert len(CS.duck_automation(w)) == 8
    held = CS.duck_automation(w, merge_gap_ms=1200)
    assert len(held) == 4 and gain(held, 2500) == -10.0


def test_no_dip_outside_the_windows_and_their_ramps():
    rnd = random.Random(59)
    for _ in range(40):
        windows = []
        for _w in range(rnd.randint(1, 9)):
            t0 = rnd.randint(0, 60000)
            windows.append({"t0_ms": t0, "t1_ms": t0 + rnd.randint(1, 6000)})
        pts = CS.duck_automation(windows)
        assert strictly_increasing(pts)
        assert all(-30.0 <= p["gain_db"] <= 0.0 for p in pts)
        for t in range(0, 70000, 37):
            near = any(w["t0_ms"] - 120 <= t <= w["t1_ms"] + 400 for w in windows)
            inside = any(w["t0_ms"] <= t <= w["t1_ms"] for w in windows)
            g = gain(pts, t)
            if inside:
                assert g == -10.0, (t, windows)
            if not near:
                # outside every window + its own ramps the lane only stays down
                # where two windows were merged (held across a short gap)
                merged = any(a["t1_ms"] < t < b["t0_ms"]
                             and b["t0_ms"] - a["t1_ms"] <= 520
                             for a in windows for b in windows)
                assert g == 0.0 or merged, (t, g, windows)


def test_speech_at_the_head_starts_part_way_down_the_ramp():
    pts = CS.duck_automation([{"t0_ms": 60, "t1_ms": 1000}])
    assert pts[0]["t_ms"] == 0 and pts[1] == {"t_ms": 60, "gain_db": -10.0}
    assert -10.0 < pts[0]["gain_db"] < 0.0          # 60 of 120 ms: half way
    assert pts[0]["gain_db"] == -5.0
    at_zero = CS.duck_automation([{"t0_ms": 0, "t1_ms": 1000}])
    # flat before its first point, as both engines read it: down from t=0
    assert gain(at_zero, 0) == -10.0 and gain(at_zero, 1000) == -10.0
    assert gain(at_zero, 1400) == 0.0


def test_no_windows_is_no_automation():
    assert CS.duck_automation([]) == []
    assert CS.duck_automation(None) == []
    # a lane with a fader and no speech keeps its level, as a flat curve
    assert CS.duck_automation([], base=-4.0) == [{"t_ms": 0, "gain_db": -4.0}]


def test_it_composes_additively_with_the_lane_curve():
    base = [{"t_ms": 0, "gain_db": -6.0}, {"t_ms": 10000, "gain_db": 0.0}]
    windows = [{"t0_ms": 2000, "t1_ms": 3000}, {"t0_ms": 7000, "t1_ms": 8000}]
    duck = CS.duck_automation(windows)
    both = CS.duck_automation(windows, base=base)
    assert strictly_increasing(both)
    for t in range(0, 12000, 50):
        want = max(-30.0, gain(base, t) + gain(duck, t))
        assert abs(gain(both, t) - want) < 0.051, t
    # compose_automation is the same sum, in any order
    assert CS.compose_automation(base, duck) == CS.compose_automation(duck, base) == both


def test_a_fader_is_a_flat_base():
    pts = CS.duck_automation([{"t0_ms": 2000, "t1_ms": 3000}], base=-4.0)
    assert gain(pts, 0) == -4.0 and gain(pts, 2500) == -14.0 and gain(pts, 9000) == -4.0


def test_the_sum_is_clamped_to_the_automation_range():
    pts = CS.duck_automation([{"t0_ms": 2000, "t1_ms": 3000}], base=-25.0)
    assert gain(pts, 2500) == -30.0            # -34 dB is past silence
    assert CS.compose_automation([{"t_ms": 0, "gain_db": 5.0}],
                                 [{"t_ms": 0, "gain_db": 4.0}]) == [{"t_ms": 0,
                                                                     "gain_db": 6.0}]


def test_it_fits_the_lane_point_budget():
    windows = [{"t0_ms": i * 1200, "t1_ms": i * 1200 + 500} for i in range(60)]
    pts = CS.duck_automation(windows)
    assert len(pts) <= 64 and strictly_increasing(pts)
    for w in windows:                           # every word is still ducked
        assert gain(pts, (w["t0_ms"] + w["t1_ms"]) // 2) == -10.0
    tight = CS.duck_automation(windows, max_points=12)
    assert len(tight) <= 12


def test_automation_at_reads_a_curve_the_way_the_render_does():
    rnd = random.Random(7)
    for _ in range(30):
        pts = sorted(({"t_ms": rnd.randint(0, 9000), "gain_db": rnd.uniform(-30, 6)}
                      for _ in range(rnd.randint(1, 8))), key=lambda p: p["t_ms"])
        for t in range(-100, 9500, 97):
            assert abs(CS.automation_at(pts, t) - mix.gain_at_ms(pts, t)) < 1e-9


# ------------------------------------------------ where the dialogue is ---

def clock_and_block(audio_refs, trim=None):
    scenes = [{"id": "s1", "idx": 0, "slug": "TALK"}]
    beats = {"s1": [
        {"id": "b1", "idx": 0, "duration_ms": 4000,
         "dialogue": [{"speaker": "Mara", "line": "I came back for the watch"}]},
        {"id": "b2", "idx": 1, "duration_ms": 5000,
         "dialogue": [{"speaker": "Tam", "line": "It is not for sale"}]},
    ]}
    clock = CS.plan_clock(scenes, beats)
    block = {"id": "blk", "t_start_ms": 0, "t_end_ms": 9000,
             # beat_ids out of shot order on purpose: shot N is the Nth beat on
             # the PLAN clock, which is how the compiler numbers them
             "beat_ids": ["b2", "b1"], "audio_refs": audio_refs,
             "trim": trim if trim is not None else {"warmup_f": 24}}
    return clock, block


def test_staged_line_slots_place_speech_on_the_take_clock():
    refs = [{"slot": 1, "kind": "line", "shot_idx": 1, "at_ms": 1700, "dur_ms": 2000,
             "name": "Mara", "text": "I came back for the watch"},
            {"slot": 2, "kind": "line", "shot_idx": 2, "at_ms": 700, "dur_ms": 1500,
             "name": "Tam", "text": "It is not for sale"},
            {"slot": 3, "kind": "voice", "name": "Mara"}]
    clock, block = clock_and_block(refs)
    per = CS.block_speech([block], None, {}, clock)["blk"]
    # shot 1's offset carries the 24-frame (1000ms) warmup; it comes off
    assert per[0] == {"t0_ms": 700, "t1_ms": 700 + 2000 + CS.SPEECH_TAIL_MS,
                      "speaker": "Mara", "source": "audio_refs"}
    # shot 2 starts 4000ms into the take; its offset is content-relative
    assert per[1]["t0_ms"] == 4700 and per[1]["t1_ms"] == 4700 + 1500 + CS.SPEECH_TAIL_MS
    assert len(per) == 2                        # a timbre ref is not a line


def test_exchange_slots_estimate_each_lines_length():
    refs = [{"slot": 1, "kind": "exchange", "asset_id": "x",
             "lines": [{"speaker": "Mara", "line": "I came back for the watch",
                        "shot_idx": 1, "order": 0, "at_ms": 300},
                       {"speaker": "Tam", "line": "It is not for sale",
                        "shot_idx": 2, "order": 0, "at_ms": 200}],
             "start": {"shot_idx": 1, "at_ms": 300}}]
    clock, block = clock_and_block(refs)
    per = CS.block_speech([block], None, {}, clock)["blk"]
    assert [(s["t0_ms"], s["source"]) for s in per] == [(300, "audio_refs"),
                                                        (4200, "audio_refs")]
    assert per[0]["t1_ms"] == 300 + 3000 + CS.SPEECH_TAIL_MS   # 6 words at 2/s


def test_the_estimate_is_the_fallback_and_a_transcript_outranks_the_refs():
    clock, block = clock_and_block([{"slot": 1, "kind": "voice"}])
    per = CS.block_speech([block], None, {}, clock)["blk"]
    assert per and all(s["source"] == "estimate" for s in per)
    clock, block = clock_and_block([{"slot": 1, "kind": "line", "shot_idx": 1,
                                     "at_ms": 1700, "dur_ms": 2000}])
    heard = {"blk": [{"t0": 0.9, "t1": 2.4, "speaker": "Mara"}]}
    per = CS.block_speech([block], None, heard, clock)["blk"]
    assert per == [{"t0_ms": 900, "t1_ms": 2400, "speaker": "Mara",
                    "source": "transcript"}]


def test_dialogue_windows_map_the_plan_through_the_trimmed_clip():
    refs = [{"slot": 1, "kind": "line", "shot_idx": 1, "at_ms": 1700, "dur_ms": 2000},
            {"slot": 2, "kind": "line", "shot_idx": 2, "at_ms": 700, "dur_ms": 1500}]
    clock, block = clock_and_block(refs)
    tracks = [{"id": "v1", "kind": "video", "idx": 0}]
    # the block is on the cut at 10s, its first second trimmed off, 6s long
    clips = [{"id": "c1", "track_id": "v1", "block_id": "blk", "t_start_ms": 10000,
              "duration_ms": 6000, "in_ms": 1000}]
    pictures = CS.pictures_of(tracks, clips)
    win = CS.dialogue_windows(pictures, [block], clock)
    # take 700..3200 -> cut 10000 + (700 - 1000) clipped to the clip's in-point
    assert (win[0]["t0_ms"], win[0]["t1_ms"]) == (10000, 10000 + 3200 - 1000)
    # take 4700..6700 -> 13700..15700, the clip ends at 16000
    assert (win[1]["t0_ms"], win[1]["t1_ms"]) == (13700, 15700)
    pts = CS.duck_automation(win)
    assert gain(pts, 11000) == -10.0 and gain(pts, 14500) == -10.0
    assert gain(pts, 9000) == 0.0 and gain(pts, 17000) == 0.0
