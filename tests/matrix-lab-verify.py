"""Read only synthetic caller reception in Q's lab. A ready cue alone cannot pass."""
import asyncio
import os
from pathlib import Path
import re
import stat
import struct
import sys
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'voice-app'))
from pipecat_local import LocalSpeech, has_speech_energy


def read_pcm():
    path = Path(sys.argv[1])
    if (os.environ.get('PI_MATRIX_LAB_ONLY') != '1' or path.parent.parent != Path('/tmp') or
            not path.parent.name.startswith('matrix-lab-voice-') or path.name != 'lead.wav'):
        raise ValueError('Invalid fixture')
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parent = os.fstat(directory)
        if parent.st_uid != os.getuid() or stat.S_IMODE(parent.st_mode) != 0o700:
            raise ValueError('Private fixture required')
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > 2 * 1024 * 1024:
                raise ValueError('Invalid recording')
            with wave.open(stream, 'rb') as audio:
                if audio.getparams()[:3] != (1, 2, 16000):
                    raise ValueError('Unexpected fixture PCM')
                frames = min(audio.getnframes(), 240000)
                audio.setpos(audio.getnframes() - frames)
                pcm = audio.readframes(frames)
                if len(pcm) != frames * 2:
                    raise ValueError('Truncated fixture PCM')
    finally:
        os.close(directory)
    return pcm


def last_speech_interval(pcm):
    """One contiguous slice of original PCM; discard earlier cue/silence, not reply phonemes."""
    start = end = 0
    for offset in range(0, len(pcm), 640):  # 20ms at 16kHz mono S16LE
        window = pcm[offset:offset + 640]
        if sum(sample * sample for sample, in struct.iter_unpack('<h', window)) < 320 * 250**2:
            continue
        if not end or offset - end > 11200:  # More than 350ms quiet separates cue from reply.
            start = offset
        end = offset + len(window)
    if not end:
        return b'', 0
    start = max(0, start - 3840)  # Preserve 120ms before the first loud frame.
    return pcm[start:end + 9600], start // 32


def reply_matches(text):
    return re.search(r'\breply is green\b', text, re.IGNORECASE) is not None


def receiver_segment(pcm):
    segment, start_ms = last_speech_interval(pcm)
    if has_speech_energy(pcm[12800:]) and has_speech_energy(segment):
        return segment, start_ms


async def main():
    try:
        pcm = read_pcm()
    except Exception:
        return 2  # Invalid or absent WAV.
    selected = receiver_segment(pcm)
    if selected is None:
        return 3  # No speech-level energy beyond the leading 400ms cue window.
    segment, start_ms = selected
    speech = LocalSpeech(Path('/engines'))
    try:
        decoded = (await speech.transcribe(1, segment)).lower()
        full = decoded if segment == pcm else await speech.transcribe(1, pcm)
    except Exception:
        return 4  # Local verifier engine failed.
    # Paired results from the same samples, not separate calls. Never expose decoded text.
    matched = reply_matches(decoded)
    print(f'captured_ms={len(pcm) // 32} segment_start_ms={start_ms} segment_ms={len(segment) // 32} '
          f'reply={int("reply" in decoded)} green={int("green" in decoded)} '
          f'full_match={int(reply_matches(full))} segment_match={int(matched)}')
    return 0 if matched else 5


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
