"""Exercise the pi-voice stdin shim without importing any real speech engine."""
import io
import runpy
import sys
import unittest
import wave
from unittest.mock import Mock, patch


def wav(channels=1, samples=8000):
    out = io.BytesIO()
    with wave.open(out, 'wb') as w:
        w.setparams((channels, 2, 16000, 0, 'NONE', 'NONE'))
        w.writeframes(b'\0\x10' * samples * channels)
    return out.getvalue()


class VoiceVoskTest(unittest.TestCase):
    def invoke(self, data, fail=False):
        module = Mock()
        decoder = module.KaldiRecognizer.return_value
        decoder.FinalResult.return_value = '{"text":"hello world"}'
        if fail:
            decoder.AcceptWaveform.side_effect = RuntimeError('private engine detail')
        args = ['shim', '-m', '/fixture/model.bin', '-nt', '-np', '-f', '-']
        with patch.dict(sys.modules, vosk=module), patch.object(sys, 'argv', args), \
                patch.object(sys, 'stdin', Mock(buffer=io.BytesIO(data))), patch.object(sys, 'stdout', io.StringIO()) as out:
            runpy.run_path('scripts/voice-vosk.py', run_name='__main__')
        module.Model.assert_called_once_with('/fixture/model.bin')
        decoder.AcceptWaveform.assert_called_once_with(b'\0\x10' * 8000)
        self.assertEqual(out.getvalue(), 'hello world\n')

    def test_transcript(self):
        self.invoke(wav())

    def test_rejects_invalid_input_and_redacts_failures(self):
        for data in (wav(2), wav(samples=240001), wav()[:-1], b''):
            with self.assertRaisesRegex(SystemExit, '^Local transcription failed$'):
                self.invoke(data)
        with self.assertRaisesRegex(SystemExit, '^Local transcription failed$'):
            self.invoke(wav(), fail=True)


if __name__ == '__main__':
    unittest.main()
