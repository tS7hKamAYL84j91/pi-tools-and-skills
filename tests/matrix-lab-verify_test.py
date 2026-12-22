"""Offline test of the receiver check: cue and reply must not be joined."""
import asyncio
from contextlib import redirect_stdout
import io
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

verifier = runpy.run_path(str(Path(__file__).with_name('matrix-lab-verify.py')))
interval = verifier['last_speech_interval']
quiet = bytes(32000)
cue = b'\xe8\x03' * 4800
reply = b'\xd0\x07' * 6400


class PostCueInterval(unittest.TestCase):
    def test_keeps_one_contiguous_reply_with_preroll_and_natural_pause(self):
        first = reply
        pause = bytes(6400)
        last = b'\xb8\x0b' * 6400
        complete = cue + quiet + first + pause + last + quiet
        segment, start_ms = interval(complete)
        self.assertEqual(start_ms, 1180)
        self.assertEqual(segment, quiet[-3840:] + first + pause + last + quiet[:9600])

    def test_quiet_and_cue_only_reject(self):
        self.assertEqual(interval(quiet), (b'', 0))
        self.assertIsNone(verifier['receiver_segment'](cue + quiet))

    def test_green_only_and_wrong_colour_reject(self):
        for text in ('green', 'reply is blue', 'reply is greenish'):
            self.assertFalse(verifier['reply_matches'](text), text)
        self.assertTrue(verifier['reply_matches']('The lab reply is green.'))

    def test_records_paired_results_without_printing_decoded_text(self):
        full_pcm = cue + quiet + reply + quiet
        segment, _ = interval(full_pcm)
        inputs = []

        class FakeSpeech:
            def __init__(self, _):
                pass

            async def transcribe(self, _, pcm):
                inputs.append(pcm)
                return 'The lab reply is green.' if pcm == segment else 'green'

        main = verifier['main']
        with patch.dict(main.__globals__, read_pcm=lambda: full_pcm, LocalSpeech=FakeSpeech), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(asyncio.run(main()), 0)
        self.assertEqual(inputs, [segment, full_pcm])
        self.assertIn('full_match=0 segment_match=1', out.getvalue())
        self.assertNotIn('reply is green', out.getvalue())


if __name__ == '__main__':
    unittest.main()
