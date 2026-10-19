"""An edited cut is not the pipeline's to change (OWNER_DECISIONS_v2 item 7).

A QA correction that out-scores its original becomes a PROPOSAL when a picture
clip of its block was edited by hand, and an episode pass pins every existing
cut's block clips to their takes before its first render.
"""
import pathlib

import cut_guard as G

BLOCK = {"id": "b1", "t_start_ms": 10000, "t_end_ms": 18000}
LAID = {"id": "c1", "track_id": "v1", "block_id": "b1", "asset_id": "a1",
        "t_start_ms": 10000, "duration_ms": 8000, "in_ms": 0, "ops": [],
        "audio_fx": [], "audio_detached": False, "linked_clip_id": None, "take_id": None}


def test_a_clip_as_the_sync_laid_it_is_not_edited():
    assert not G.clip_edited(LAID, BLOCK)
    assert not G.clip_edited({**LAID, "duration_ms": 8030, "t_start_ms": 9980}, BLOCK)


def test_every_hand_edit_counts():
    for change in ({"in_ms": 1200}, {"duration_ms": 6000}, {"t_start_ms": 14000},
                   {"audio_detached": True}, {"linked_clip_id": "c9"},
                   {"ops": [{"op": "flip", "axis": "h"}]}, {"audio_fx": [{"id": "eq"}]}):
        assert G.clip_edited({**LAID, **change}, BLOCK), change


def test_pin_plan_pins_each_clip_to_the_take_it_plays():
    clips = [{"id": "c1", "block_id": "b1", "asset_id": "a1"},
             {"id": "c2", "block_id": "b1", "asset_id": "a2"},
             {"id": "c3", "block_id": "b2", "asset_id": "a9"},      # no such take
             {"id": "c4", "block_id": "b1", "asset_id": "a1", "take_id": "t1"}]
    takes = [{"id": "t1", "block_id": "b1", "asset_id": "a1"},
             {"id": "t2", "block_id": "b1", "asset_id": "a2"},
             {"id": "t3", "block_id": "b2", "asset_id": "a3"}]
    assert G.pin_plan(clips, takes) == {"t1": ["c1"], "t2": ["c2"]}


class FakeSB:
    def __init__(self, tables):
        self.t, self.patches = tables, []

    def get(self, path):
        table, _, q = path.partition("?")
        rows = self.t.get(table, [])
        for part in q.split("&"):
            k, _, v = part.partition("=")
            if k in ("select", "limit", "offset") or not v:
                continue
            if v.startswith("eq."):
                rows = [r for r in rows if str(r.get(k)) == v[3:]]
            elif v.startswith("in.("):
                ids = v[4:-1].split(",")
                rows = [r for r in rows if r.get(k) in ids]
            elif v == "is.null":
                rows = [r for r in rows if r.get(k) is None]
            elif v == "not.is.null":
                rows = [r for r in rows if r.get(k) is not None]
        if "offset=" in q and not q.endswith("offset=0"):
            return []
        return rows

    def patch(self, path, body, want_rows=False):
        self.patches.append((path, body))


def test_pin_episode_cuts_pins_only_unpinned_block_clips(monkeypatch):
    fake = FakeSB({
        "timelines": [{"id": "tl1", "episode_id": "e1", "name": "Main"}],
        "tracks": [{"id": "v1", "timeline_id": "tl1", "kind": "video"}],
        "clips": [{**LAID}, {**LAID, "id": "c2", "take_id": "t0"},
                  {**LAID, "id": "c3", "block_id": None}],
        "block_takes": [{"id": "t1", "block_id": "b1", "asset_id": "a1"}]})
    monkeypatch.setattr(G, "sb", fake)
    assert G.pin_episode_cuts("e1") == (1, 0)
    assert fake.patches == [("clips?id=in.(c1)&take_id=is.null", {"take_id": "t1"})]


def test_edited_clips_ignores_pinned_and_audio_lane_clips(monkeypatch):
    fake = FakeSB({
        "generation_blocks": [BLOCK],
        "tracks": [{"id": "v1", "timeline_id": "tl1", "kind": "video"},
                   {"id": "a1", "timeline_id": "tl1", "kind": "audio"}],
        "timelines": [{"id": "tl1", "name": "Main"}],
        "clips": [{**LAID, "id": "c1", "in_ms": 900},
                  {**LAID, "id": "c2", "in_ms": 900, "take_id": "t1"},
                  {**LAID, "id": "c3", "track_id": "a1", "in_ms": 900},
                  {**LAID, "id": "c4"}]})
    monkeypatch.setattr(G, "sb", fake)
    clips, cuts = G.edited_clips("b1")
    assert [c["id"] for c in clips] == ["c1"] and cuts == ["Main"]


WORKER = pathlib.Path(G.__file__).resolve().parent


def test_a_pass_pins_before_it_renders():
    src = (WORKER / "handlers" / "blocks.py").read_text(encoding="utf-8")
    body = src[src.index("def handle_master_pass("):]
    assert body.index("_pin_cuts_for_pass(") < body.index('sb.insert("block_takes"')
    assert 'payload.get("episode_pass") and not payload.get("take_of")' in body
