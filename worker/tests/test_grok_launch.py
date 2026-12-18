"""Grok episodes pack to the API's own ceiling and are not stamped as H3."""
from handlers.blocks import grok_block_limits


def test_grok_packs_to_fifteen_seconds():
    assert grok_block_limits({"model_id": "grok-imagine-video-1.5"}) == {
        "block_max_ms": 15000, "grid": "grok",
    }
    assert grok_block_limits({
        "params": {"model_id": "grok-imagine-video-1.5-lite"},
    })["grid"] == "grok"
    assert grok_block_limits({"model_id": "grok-cli-video"})["block_max_ms"] == 15000


def test_a_checkpoint_is_not_a_grok_ceiling():
    assert grok_block_limits({"model_id": "h3-pdd-local"}) is None
    assert grok_block_limits({}) is None
    assert grok_block_limits({"params": {"model_key": "minimax-h3"}}) is None
