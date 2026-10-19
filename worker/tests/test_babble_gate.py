"""The babble gate's edit (babble_gate.py + the cue sheet's `gate` op): a
dialogue clip split around its take's stray speech, the pieces tiling the clip
exactly, dipped -24 dB with 80 ms fades at every gain change, against the
review of the take the clip PLAYS — and never split twice."""
import babble_gate as BG
import cue_sheet as CS
from handlers import cues

from test_cue_handlers import FakeSB


CLIP = {"id": "d1", "track_id": "dl", "asset_id": "a1", "block_id": "g1", "label": "Block 3 · audio",
        "t_start_ms": 10000, "duration_ms": 8000, "in_ms": 0, "out_ms": 8000, "gain_db": -2.0,
        "ops": [], "linked_clip_id": "p1"}


def _tiles(pieces, clip):
    assert pieces[0]["t_start_ms"] == clip["t_start_ms"]
    for p, q in zip(pieces, pieces[1:]):
        assert p["t_start_ms"] + p["duration_ms"] == q["t_start_ms"]
        assert p["out_ms"] == q["in_ms"]
    last = pieces[-1]
    assert last["t_start_ms"] + last["duration_ms"] == clip["t_start_ms"] + clip["duration_ms"]


def test_one_dip_splits_a_clip_into_three_that_tile_it():
    pieces = BG.split_clip(CLIP, [[3000, 4200]])
    assert [p["gated"] for p in pieces] == [False, True, False]
    _tiles(pieces, CLIP)
    assert [p["gain_db"] for p in pieces] == [-2.0, -26.0, -2.0]      # the clip's own gain kept
    fades = [next(o for o in p["ops"] if o["op"] == "fade") for p in pieces]
    assert (fades[0]["in_ms"], fades[0]["out_ms"]) == (0, 80)
    assert (fades[1]["in_ms"], fades[1]["out_ms"]) == (80, 80)
    assert (fades[2]["in_ms"], fades[2]["out_ms"]) == (80, 0)
    assert pieces[1]["t_start_ms"] == 13000 and pieces[1]["in_ms"] == 3000


def test_a_sliver_between_dips_or_at_an_end_is_folded_in():
    pieces = BG.split_clip(CLIP, [[1000, 2000], [2150, 3000], [7880, 9000]])
    assert [p["gated"] for p in pieces] == [False, True, False, True]
    assert pieces[1]["in_ms"] == 1000 and pieces[1]["out_ms"] == 3000      # 150 ms gap merged
    assert pieces[-1]["out_ms"] == 8000                                   # to the clip's end
    _tiles(pieces, CLIP)


def test_a_dip_outside_the_played_window_leaves_the_clip_alone():
    trimmed = {**CLIP, "in_ms": 2000, "duration_ms": 3000}
    assert BG.split_clip(trimmed, [[6000, 6500]]) == []
    assert BG.split_clip(trimmed, []) == []


def test_the_clips_own_fades_and_other_ops_survive_the_split():
    clip = {**CLIP, "ops": [{"op": "fade", "in_ms": 300, "out_ms": 500},
                            {"op": "speed", "rate": 2.0}], "duration_ms": 4000}
    pieces = BG.split_clip(clip, [[3000, 4000]], rate=2.0)
    _tiles(pieces, clip)
    assert all({"op": "speed", "rate": 2.0} in p["ops"] for p in pieces)
    first = next(o for o in pieces[0]["ops"] if o["op"] == "fade")
    last = next(o for o in pieces[-1]["ops"] if o["op"] == "fade")
    assert first["in_ms"] == 300 and last["out_ms"] == 500
    # at double speed 1 s of take is 0.5 s of timeline
    assert pieces[1]["t_start_ms"] == 11500 and pieces[1]["duration_ms"] == 500


def _cut(clips, tracks=None):
    tracks = tracks or [{"id": "v1", "kind": "video", "idx": 0, "name": "V1"},
                        {"id": "dl", "kind": "audio", "idx": 1, "name": "Dialogue"},
                        {"id": "mu", "kind": "audio", "idx": 2, "name": "Music"}]
    return {"tracks": tracks, "clips": clips, "assets": {}}


def test_the_plan_gates_dialogue_lanes_by_the_take_each_clip_plays():
    music = {**CLIP, "id": "m1", "track_id": "mu", "linked_clip_id": None}
    other = {**CLIP, "id": "d2", "asset_id": "a2", "t_start_ms": 20000}
    gates = {"a1": {"spans_ms": [[3000, 4200]], "words": "up his frinding"}}
    plan = BG.plan(_cut([CLIP, music, other]), gates)
    assert [s["clip_id"] for s in plan["split"]] == ["d1"]           # music lane, other take: no
    assert plan["split"][0]["sig"] == "3000-4200" and plan["notes"]


def test_a_reversed_clip_is_reported_and_a_gated_clip_is_never_cut_twice():
    rev = {**CLIP, "ops": [{"op": "reverse"}]}
    gates = {"a1": {"spans_ms": [[3000, 4200]]}}
    plan = BG.plan(_cut([rev]), gates)
    assert not plan["split"] and "reversed" in plan["skipped"][0]["why"]
    record = {"d1": {"asset_id": "a1", "sig": "3000-4200", "pieces": ["d1", "c9", "c10"]}}
    piece = {**CLIP, "id": "c9", "in_ms": 3000}
    assert BG.plan(_cut([CLIP, piece]), gates, record)["split"] == []
    # the clip plays another take now: said, not re-cut
    moved = {**CLIP, "asset_id": "a7"}
    plan = BG.plan(_cut([moved]), {"a7": {"spans_ms": [[100, 900]]}}, record)
    assert not plan["split"] and "earlier take" in plan["skipped"][0]["why"]


def _world():
    babble = {"judged": True, "spans_ms": [[3000, 4200]], "gate_db": -24.0, "fade_ms": 80,
              "gated": [{"w": "up", "s": 3.12, "e": 3.4}]}
    return {
        "storyboards": [{"id": "sb1", "episode_id": "ep1", "audio_meta": {}, "brief": {}}],
        "episodes": [{"id": "ep1", "project_id": "p1"}],
        "scenes": [], "beats": [], "generation_blocks": [], "assets": [],
        "timelines": [{"id": "tl1", "render_stale": False}],
        "tracks": [{"id": "v1", "timeline_id": "tl1", "kind": "video", "idx": 0, "name": "V1"},
                   {"id": "dl", "timeline_id": "tl1", "kind": "audio", "idx": 1,
                    "name": "Dialogue"}],
        "clips": [dict(CLIP), {"id": "p1", "track_id": "v1", "asset_id": "a1", "block_id": "g1",
                               "t_start_ms": 10000, "duration_ms": 8000, "in_ms": 0,
                               "audio_detached": True, "linked_clip_id": "d1"}],
        "block_takes": [{"id": "t1", "asset_id": "a1", "block_id": "g1"}],
        "take_reviews": [{"take_id": "t1", "metrics": {"babble": babble}}],
    }


def test_the_gate_op_splits_records_and_never_repeats(monkeypatch):
    fake = FakeSB(_world())
    monkeypatch.setattr(cues, "sb", fake)
    story = fake.t["storyboards"][0]
    dry = cues._gate({"id": "j1"}, story, {"timeline_id": "tl1", "dry_run": True})
    assert dry["applied"] is False and dry["split"][0]["dips"] == 1 and not fake.inserts
    out = cues._gate({"id": "j2"}, story, {"timeline_id": "tl1"})
    assert out["applied"] and out["split"] and out["inserted"] == 2
    first = next(b for p, b in fake.patches if p == "clips?id=eq.d1")
    assert first["duration_ms"] == 3000 and first["gain_db"] == -2.0     # keeps its row + link
    added = [r for t, r in fake.inserts if t == "clips"]
    assert [r["gain_db"] for r in added] == [-26.0, -2.0]
    assert added[0]["label"] == "Block 3 · audio · gated 2"
    assert ("timelines?id=eq.tl1", {"render_stale": True}) in fake.patches
    saved = next(b for p, b in fake.patches if p.startswith("storyboards"))["audio_meta"]
    rec = saved["cue_sheet"]["mix"]["gate"]["tl1"]["d1"]
    assert rec["asset_id"] == "a1" and rec["pieces"][0] == "d1" and len(rec["pieces"]) == 3
    # run it again on the cut as it now is: nothing is cut twice
    story["audio_meta"] = saved
    again = cues._gate({"id": "j3"}, story, {"timeline_id": "tl1"})
    assert not again["split"] and not again["applied"]
    assert len([r for t, r in fake.inserts if t == "clips"]) == 2


def test_placement_gates_only_when_asked(monkeypatch):
    fake = FakeSB(_world())
    monkeypatch.setattr(cues, "sb", fake)
    calls = []
    monkeypatch.setattr(cues, "_gate_cut",
                        lambda story, tl, sheet, dry_run: calls.append((tl, dry_run)) or {})
    monkeypatch.setattr(cues, "backfill_quiet", lambda sheet: 0)
    monkeypatch.setattr(cues, "build_cut", lambda story, tl: {
        "tracks": [], "clips": [], "assets": {}, "blocks": [], "pictures": [], "speech": [],
        "levels": {}, "voice": {}, "timeline_id": tl})
    story = {"id": "sb1", "audio_meta": {"cue_sheet": {"cues": [
        {"id": "mu-A", "kind": "music", "start_ms": 0, "end_ms": 1000}]}}}
    cues._place({"id": "j"}, story, {"timeline_id": "tl1"})
    assert calls == []
    cues._place({"id": "j"}, story, {"timeline_id": "tl1", "gate_babble": True})
    assert calls == [("tl1", False)]


def _gated_cut(**moved):
    """A picture and its dialogue half, gated into three pieces that tile it.
    `moved` patches piece or picture rows by id, the way an edit would; "gone"
    deletes one."""
    pieces = BG.split_clip(CLIP, [[3000, 4200]])
    rows = [{**CLIP, **{k: pieces[0][k] for k in BG.PIECE_KEYS}}]
    rows += [{**CLIP, "id": "d%d" % n, "linked_clip_id": None,
              **{k: p[k] for k in BG.PIECE_KEYS}} for n, p in enumerate(pieces[1:], 2)]
    rows.append({"id": "p1", "track_id": "v1", "asset_id": "a1", "block_id": "g1",
                 "t_start_ms": 10000, "duration_ms": 8000, "in_ms": 0, "out_ms": 8000,
                 "audio_detached": True, "linked_clip_id": "d1"})
    rows = [{**r, **moved.get(r["id"], {})} for r in rows if moved.get(r["id"]) != "gone"]
    sheet = {"cues": [], "mix": {"gate": {"tl1": {"d1": {"asset_id": "a1",
                                                          "pieces": ["d1", "d2", "d3"]}}}}}
    return sheet, {**_cut(rows), "timeline_id": "tl1"}


def test_an_intact_gate_reports_nothing():
    sheet, cut = _gated_cut()
    assert CS.gate_breaks(sheet, cut) == []
    assert CS.check_mix(sheet, cut) == []          # and nothing else trips on the pieces


def test_a_picture_moved_or_trimmed_after_the_gate_is_reported():
    # the link carries the FIRST piece with the picture and leaves the rest
    sheet, cut = _gated_cut(p1={"t_start_ms": 12000}, d1={"t_start_ms": 12000})
    (i,) = [i for i in CS.check_mix(sheet, cut) if i["code"] == "GATE_BROKEN"]
    assert i["severity"] == "high" and i["at_ms"] == 12000
    # a trim of the picture stretches the first piece over the others
    sheet, cut = _gated_cut(d1={"duration_ms": 8000, "out_ms": 8000})
    assert [b["severity"] for b in CS.gate_breaks(sheet, cut)] == ["high"]
    # a piece dragged to another lane
    sheet, cut = _gated_cut(d3={"track_id": "mu"})
    assert [b["severity"] for b in CS.gate_breaks(sheet, cut)] == ["high"]


def test_a_deleted_piece_is_noted_and_a_gone_clip_or_another_cut_is_not():
    sheet, cut = _gated_cut(d2="gone")
    (b,) = CS.gate_breaks(sheet, cut)
    assert b["severity"] == "low" and "1 piece" in b["message"]
    sheet, cut = _gated_cut(d1="gone")
    assert CS.gate_breaks(sheet, cut) == []
    sheet, cut = _gated_cut(p1={"t_start_ms": 12000}, d1={"t_start_ms": 12000})
    assert CS.gate_breaks(sheet, {**cut, "timeline_id": "tl2"}) == []
