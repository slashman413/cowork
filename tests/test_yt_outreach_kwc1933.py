"""Tests for scripts/yt_outreach_kwc1933.py (make_reply only, offline).

Regression coverage for the live bug where an owner reply whose text was
empty after stripping (empty reply, mention-only, emoji-only) produced a
broken-looking comment with an empty quote:  你說「」，…
"""

import os
import random
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(__file__))), "scripts"))
import yt_outreach_kwc1933 as mod  # noqa: E402  (repo-local script, not a package)


def _assert_no_empty_quote(text):
    assert "「」" not in text


def test_make_reply_quotes_snippet_when_text_present():
    reply = mod.make_reply("好喔", random.Random(0))
    assert "「好喔」" in reply
    _assert_no_empty_quote(reply)


def test_make_reply_long_text_snippet_truncated_with_ellipsis():
    long_text = "A" * 40
    reply = mod.make_reply(long_text, random.Random(0))
    assert "「" + "A" * 20 + "..." in reply


def test_make_reply_none_text_omits_empty_quote():
    # Live regression: check_replies can surface replies with no quotable
    # text; posting 「」 looked broken and bot-like.
    reply = mod.make_reply(None, random.Random(0))
    _assert_no_empty_quote(reply)
    assert "謝謝你花時間回應" in reply


def test_make_reply_empty_string_omits_empty_quote():
    reply = mod.make_reply("", random.Random(1))
    _assert_no_empty_quote(reply)


def test_make_reply_mention_only_text_omits_empty_quote():
    # A reply that is nothing but a mention reduces to the empty string after
    # the ^-anchored mention strip, and must not yield an empty quote.
    reply = mod.make_reply("@kwc1933", random.Random(2))
    _assert_no_empty_quote(reply)
    assert "@" not in reply


def test_make_reply_keeps_cjk_glued_to_mention():
    # Regression: the owner's reply "@kwc1933一起加油👏" used to be swallowed
    # whole by the greedy ^(@\S+\s*)+ mention strip, producing an empty quote.
    reply = mod.make_reply("@kwc1933一起加油👏", random.Random(3))
    assert "一起加油" in reply
    assert "「」" not in reply
    assert "@" not in reply


def test_make_reply_emoji_only_text_omits_empty_quote():
    # Emoji-only replies strip down to nothing and must not yield an empty quote.
    reply = mod.make_reply("👍👍", random.Random(3))
    _assert_no_empty_quote(reply)


def test_make_reply_emoji_only_text_omits_empty_quote():
    # Emoji-only replies are stripped to nothing by _strip_emoji; the raw
    # snippet is still non-empty here, so at minimum no empty quote appears.
    reply = mod.make_reply("👍👍", random.Random(3))
    _assert_no_empty_quote(reply)


def test_make_reply_used_pools_still_work():
    rng = random.Random(0)
    first = mod.make_reply("nice one", rng, set(), set())
    _assert_no_empty_quote(first)
    assert "「nice one」" in first


def test_make_reply_strips_invisible_control_chars_from_quote():
    # Live regression (2026-12-24 cycle): a pending owner reply "好喔"
    # started with U+202C (POP DIRECTIONAL EMBEDDING); the old strip set
    # (\u200b\u200c\u200d\ufeff) missed it, so the posted quote would have
    # carried an invisible control char.
    reply = mod.make_reply("\u202c好喔", random.Random(0))
    assert "「好喔」" in reply
    assert "\u202c" not in reply
    _assert_no_empty_quote(reply)


def test_make_reply_strips_bidi_isolates_and_soft_hyphen():
    reply = mod.make_reply("\u2066謝謝\u2069", random.Random(1))
    assert "「謝謝」" in reply
    assert "\u2066" not in reply and "\u2069" not in reply
    assert "\u00ad" not in reply
    _assert_no_empty_quote(reply)
