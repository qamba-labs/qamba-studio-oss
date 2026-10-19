"""Seed diversity across an episode's blocks (Maestro review, h3-core item 6):
opt-in, stored per block."""
from handlers import blocks as B


def test_off_the_launch_seed_is_unchanged():
    assert B.block_seed(7, 12, False) == 7
    assert B.block_seed(None, 12, False) is None


def test_on_each_block_strides_from_the_base():
    assert B.block_seed(7, 0, True) == 7
    assert B.block_seed(7, 3, True) == 7 + 3 * 1_000_003
    assert B.block_seed(None, 1, True) == 42 + 1_000_003
    assert B.block_seed(B.SEED_MOD - 1, 1, True) == (B.SEED_MOD - 1 + 1_000_003) % B.SEED_MOD


def test_it_rides_the_block_flags():
    assert "vary_seed" in B._BLOCK_FLAGS
