#!/usr/bin/env python3
"""Optional local Vosk shim for the pi-voice whisper-cli stdin contract."""
import io
import json
import sys
import wave


def transcribe(model_path, source):
    # localSpeech writes a 44-byte PCM WAV header and at most 15 seconds.
    data = source.read(480045)
    if len(data) > 480044:
        raise ValueError("oversize")
    with wave.open(io.BytesIO(data), "rb") as wav:
        count = wav.getnframes()
        if wav.getparams()[:3] != (1, 2, 16000) or not 0 < count <= 240000:
            raise ValueError("format")
        pcm = wav.readframes(count)
        if len(pcm) != count * 2:
            raise ValueError("truncated")
    from vosk import KaldiRecognizer, Model, SetLogLevel
    SetLogLevel(-1)
    recognizer = KaldiRecognizer(Model(model_path), 16000)
    recognizer.AcceptWaveform(pcm)
    return json.loads(recognizer.FinalResult())["text"].strip()


if __name__ == "__main__":
    try:
        if sys.argv[1:2] != ["-m"] or sys.argv[3:] != ["-nt", "-np", "-f", "-"]:
            raise ValueError("arguments")
        print(transcribe(sys.argv[2], sys.stdin.buffer))
    except Exception:
        sys.exit("Local transcription failed")
