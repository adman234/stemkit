"""The parts of lyrics_align.py that need no model: LRC parsing, the shift
check against the singing, window cutting for Whisper, and lining Whisper's
words up against the lyrics."""

import sys
import unittest
from pathlib import Path

import numpy as np

PYTHON_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PYTHON_DIR))

import lyrics_align as la  # noqa: E402


def fake_emissions(lines, starts, total):
    """log probabilities that 'hear' each line's letters from its start, one
    letter every 3 frames, and blank everywhere else"""
    T = int(total / la.FRAME)
    em = np.full((T, 32), -12.0, np.float32)
    em[:, la.BLANK] = -0.01
    for text, start in zip(lines, starts):
        tokens, _ = la.tokens_for(text.split())
        f = int(start / la.FRAME)
        for tok in tokens:
            if f >= T:
                break
            em[f, :] = -12.0
            em[f, tok] = -0.01
            f += 3
    return em


class ParseTest(unittest.TestCase):
    def test_lrc_times_offset_and_sections(self):
        lrc = "[ar:Someone]\n[offset:+500]\n[00:10.00]Hello there\n[00:12.50][00:30.00]Again\n[00:14.00][Chorus]\n[00:15.00]♪\n"
        got = la.parse_lrc(lrc)
        self.assertEqual([round(t, 2) for t, _ in got], [9.5, 12.0, 13.5, 14.5, 29.5])
        self.assertEqual([w for _, w in got], ["Hello there", "Again", "", "", "Again"])

    def test_word_times_and_colon_centiseconds(self):
        got = la.parse_lrc("[01:02:50]<01:02.50>One <01:03.00>two\n")
        self.assertEqual(got, [(62.5, "One two")])

    def test_plain_lines_drop_labels(self):
        self.assertEqual(la.plain_lines("[Verse 1]\nFirst line\n\n(x2)\nSecond line"), ["First line", "Second line"])

    def test_spellable(self):
        self.assertEqual(la.spellable(["hello world"]), 1.0)
        self.assertLess(la.spellable(["こんにちは世界"]), 0.1)
        self.assertEqual(la.spellable(["café olé"]), 1.0)


class ShiftTest(unittest.TestCase):
    LINES = [
        "we walk along the river",
        "under a silver morning",
        "nobody knows the reason",
        "nothing is left to borrow",
        "carry the lantern higher",
        "into the quiet water",
    ]

    def test_finds_a_constant_shift(self):
        lrc_starts = [5.0 + 4.0 * i for i in range(len(self.LINES))]
        sung = [s + 7.3 for s in lrc_starts]  # the video has a 7.3 s intro
        em = fake_emissions(self.LINES, sung, 50.0)
        shift = la.estimate_shift(em, list(zip(lrc_starts, self.LINES)))
        self.assertAlmostEqual(shift, 7.3, delta=0.3)

    def test_no_shift_when_times_are_right(self):
        starts = [5.0 + 4.0 * i for i in range(len(self.LINES))]
        em = fake_emissions(self.LINES, starts, 40.0)
        self.assertEqual(la.estimate_shift(em, list(zip(starts, self.LINES))), 0.0)

    def test_synced_lines_align_after_shift(self):
        lrc_starts = [5.0 + 4.0 * i for i in range(len(self.LINES))]
        sung = [s - 3.0 for s in lrc_starts]  # times made against a longer release
        em = fake_emissions(self.LINES, sung, 40.0)
        timed = list(zip(lrc_starts, self.LINES))
        shift = la.estimate_shift(em, timed)
        timed = [(t + shift, x) for t, x in timed]
        lines = la.align_synced(em, timed, 40.0, lambda f: None)
        self.assertFalse(any(l.get("estimated") for l in lines))
        for line, s in zip(lines, sung):
            self.assertAlmostEqual(line["start"], s, delta=0.15)

    def test_plain_alignment_keeps_good_lines(self):
        starts = [3.0 + 5.0 * i for i in range(len(self.LINES))]
        em = fake_emissions(self.LINES, starts, 40.0)
        lines = la.align_plain(em, self.LINES)
        self.assertIsNotNone(lines)
        for line, s in zip(lines, starts):
            self.assertAlmostEqual(line["start"], s, delta=0.15)


class WindowTest(unittest.TestCase):
    def test_windows_follow_the_singing(self):
        sr = la.SAMPLE_RATE
        audio = np.zeros(sr * 70, np.float32)
        rng = np.random.default_rng(1)
        for a, b in [(2, 8), (9, 15), (40, 66)]:
            audio[a * sr : b * sr] = 0.2 * rng.standard_normal((b - a) * sr)
        wins = la.voiced_windows(audio)
        self.assertTrue(all(b - a <= 30.0 for a, b in wins))
        # the first two phrases share a window; silence 15-40 s is skipped
        self.assertAlmostEqual(wins[0][0], 1.8, delta=0.3)
        self.assertTrue(all(not (16 < a < 39) for a, _ in wins))
        covered = sum(b - a for a, b in wins)
        self.assertLess(covered, 45)

    def test_repetition_is_caught(self):
        self.assertTrue(la.repetitive("oh oh oh oh " * 30))
        self.assertFalse(la.repetitive("we walk along the river under a silver morning and nobody knows"))


class GuidedTest(unittest.TestCase):
    def test_lyrics_take_whisper_times(self):
        heard = [
            {"start": 10.0, "end": 10.4, "text": "We"},
            {"start": 10.4, "end": 10.9, "text": "walk"},
            {"start": 11.0, "end": 11.8, "text": "along"},
            {"start": 20.0, "end": 20.5, "text": "nobody"},
            {"start": 20.6, "end": 21.0, "text": "nose"},  # misheard
            {"start": 21.0, "end": 21.5, "text": "the"},
            {"start": 21.5, "end": 22.0, "text": "reason"},
        ]
        guided = la.guided_times([["We", "walk", "along"], ["Nobody", "knows", "the", "reason"]], heard)
        (t1, share1), (t2, share2) = guided
        self.assertGreater(share1, 0.9)
        self.assertAlmostEqual(t1[1][0], 10.4, delta=0.2)
        self.assertGreater(share2, 0.7)
        self.assertAlmostEqual(t2[3][0], 21.5, delta=0.2)

    def test_cjk_lines_are_timed_by_character(self):
        heard = [{"start": 5.0, "end": 5.3, "text": "君"}, {"start": 5.3, "end": 5.6, "text": "の"},
                 {"start": 5.6, "end": 6.2, "text": "名前"}]
        lines = [{"start": 4.0, "end": 8.0, "text": "君の名前", "words": [], "estimated": True}]
        fixed = la.apply_guided(lines, heard, only_estimated=True)
        self.assertEqual(fixed, 1)
        self.assertEqual([w["text"] for w in lines[0]["words"]], ["君", "の", "名", "前"])
        self.assertAlmostEqual(lines[0]["start"], 5.0, delta=0.2)
        self.assertNotIn("estimated", lines[0])

    def test_transcript_lines_break_at_pauses(self):
        words = [{"start": 1.0 + 0.3 * i, "end": 1.25 + 0.3 * i, "text": w} for i, w in enumerate("one two three four".split())]
        words += [{"start": 5.0 + 0.3 * i, "end": 5.25 + 0.3 * i, "text": w} for i, w in enumerate("five six seven".split())]
        lines = la.transcript_lines(words)
        self.assertEqual([l["text"] for l in lines], ["one two three four", "five six seven"])

    def test_transcript_lines_break_at_capitals(self):
        def lines(text):
            words = [{"start": 0.3 * i, "end": 0.3 * i + 0.3, "text": w} for i, w in enumerate(text.split())]
            return [l["text"] for l in la.transcript_lines(words)]

        self.assertEqual(lines("Never gonna give you up Never gonna let you down and I know"),
                         ["Never gonna give you up", "Never gonna let you down and I know"])
        self.assertEqual(lines("Der Mond und die Sonne am Himmel Nacht"), ["Der Mond und die Sonne am Himmel Nacht"])

    def test_a_word_heard_by_two_windows_is_kept_once(self):
        first = [{"start": 62.0, "end": 62.4, "text": "for"}]
        again = [{"start": 62.5, "end": 62.9, "text": "For"}, {"start": 63.0, "end": 63.2, "text": "so"}]
        self.assertEqual([w["text"] for w in la.without_repeat(first, again, 62.95)], ["so"])
        later = [{"start": 63.5, "end": 63.9, "text": "for"}]
        self.assertEqual(la.without_repeat(first, later, 62.95), later)


class DecoderTest(unittest.TestCase):
    def test_token_starts_follow_the_attention(self):
        rng = np.random.default_rng(0)
        starts = [10, 60, 85, 150, 210]
        att = rng.random((3, 5, 260)) * 0.05
        for k, (a, b) in enumerate(zip(starts, starts[1:] + [260])):
            att[:, k, a:b] += 1.0
        found = la.token_starts(att)
        self.assertEqual(found, sorted(found))
        for want, got in zip(starts[1:], found[1:]):
            self.assertAlmostEqual(got, want, delta=5)

    def test_stock_phrases_are_dropped_only_over_long_stretches(self):
        self.assertTrue(la.made_up(" Thank you.", 14.0))
        self.assertTrue(la.made_up("ご視聴ありがとうございました。", 10.0))
        self.assertFalse(la.made_up("Thank you.", 1.5))
        self.assertFalse(la.made_up("Thank you for the music", 14.0))


if __name__ == "__main__":
    unittest.main()
