"""Single-call Pipecat stages. No transport, service, provider or device discovery."""
from unittest.mock import patch
from collections import deque
from dataclasses import dataclass

from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.audio.vad.vad_controller import VADController
from pipecat.frames.frames import (CancelFrame, DataFrame, EndFrame, InputAudioRawFrame,
                                  InterruptionFrame, StartFrame, VADUserStartedSpeakingFrame,
                                  VADUserStoppedSpeakingFrame)
# Pipecat 1.4 imports an unused sentence tokenizer that otherwise downloads punkt_tab.
with patch('nltk.download', return_value=False):
    from pipecat.pipeline.pipeline import Pipeline
    from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.frame_processor import FrameProcessor
from pipecat.turns.user_stop.turn_analyzer_user_turn_stop_strategy import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_controller import UserTurnController
from pipecat.turns.user_turn_strategies import UserTurnStrategies


@dataclass
class Turn(DataFrame):
    number: int
    value: bytes | str


class Detector(FrameProcessor):
    def __init__(self, port):
        super().__init__()
        self.port = port
        self.number = 0
        self.recording = False
        self.discarding = False
        self.frames = deque()
        params = VADParams(stop_secs=0.45)
        self.vad = VADController(SileroVADAnalyzer(sample_rate=16000, params=params), audio_idle_timeout=0)
        strategy = TurnAnalyzerUserTurnStopStrategy(
            turn_analyzer=LocalSmartTurnAnalyzerV3(sample_rate=16000, cpu_count=1), wait_for_transcript=False)
        self.turns = UserTurnController(user_turn_strategies=UserTurnStrategies(stop=[strategy]))

        @self.vad.event_handler('on_speech_started')
        async def onset(_):
            await self.turns.process_frame(VADUserStartedSpeakingFrame(start_secs=params.start_secs))

        @self.vad.event_handler('on_speech_stopped')
        async def quiet(_):
            await self.turns.process_frame(VADUserStoppedSpeakingFrame(stop_secs=params.stop_secs))

        @self.turns.event_handler('on_user_turn_started')
        async def started(_, strategy, options):
            self.number += 1
            self.recording = True
            await self.broadcast_interruption()
            await self.port.start(self.number)

        @self.turns.event_handler('on_user_turn_stopped')
        async def stopped(*_):
            if self.recording:
                self.recording = False
                await self.push_frame(Turn(self.number, b''.join(self.frames)))
                self.frames.clear()
            self.discarding = False

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, StartFrame):
            for controller in (self.vad, self.turns):
                await controller.setup(self.task_manager)
                await controller.process_frame(frame)
        if isinstance(frame, InputAudioRawFrame):
            if frame.sample_rate != 16000 or frame.num_channels != 1 or len(frame.audio) != 640:
                await self.push_error(error_msg='Invalid microphone format', fatal=True)
                return
            if not self.recording and len(self.frames) >= 25:
                self.frames.popleft()
            if self.recording and len(self.frames) >= 750:
                # Discard an overlong (>15s) utterance entirely; stay alive for the next turn.
                self.frames.clear()
                self.recording = False
                self.discarding = True
            elif not self.discarding:
                self.frames.append(frame.audio)
            await self.vad.process_frame(frame)
            await self.turns.process_frame(frame)
            return
        await self.push_frame(frame, direction)

    async def cleanup(self):
        await self.vad.cleanup()
        await self.turns.cleanup()
        await super().cleanup()


class Stage(FrameProcessor):
    """Keep blocking work on Pipecat's interruptible data queue, never the VAD task."""
    def __init__(self, detector, transform, *, sink=None, name):
        super().__init__(name=name)
        self.detector, self.transform, self.sink = detector, transform, sink

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        try:
            if self.sink and isinstance(frame, (InterruptionFrame, EndFrame, CancelFrame)):
                await self.sink.clear()
            if isinstance(frame, Turn):
                if frame.number != self.detector.number:
                    return
                result = await self.transform(frame.number, frame.value)
                if frame.number == self.detector.number and result:
                    await self.push_frame(Turn(frame.number, result))
                return
            await self.push_frame(frame, direction)
        except Exception:
            await self.push_error(error_msg='Voice stage unavailable', fatal=True)


def voice_pipeline(port, speech, sink):
    """The owner supplies an admitted reviewed port, local speech and an acknowledged PCM sink."""
    detector = Detector(port)

    async def output(number, pcm):
        if not isinstance(pcm, bytes) or not pcm or len(pcm) % 2 or len(pcm) > 22050 * 2 * 60:
            raise ValueError('Invalid synthesis')
        for pos in range(0, len(pcm), 1764):
            if detector.number != number:
                return
            await sink.write(number, pcm[pos:pos + 1764])
        await sink.drain(number)
        if detector.number == number:
            await port.delivered(number)

    pipeline = Pipeline([detector, Stage(detector, speech.transcribe, name='LocalSTT'),
                         Stage(detector, port.review, name='ReviewedPi'),
                         Stage(detector, speech.synthesize, name='LocalTTS'),
                         Stage(detector, output, name='DesktopPCM', sink=sink)])
    # Call lifetime is bounded by the owner's liveUntil and broker revocation.
    return PipelineWorker(pipeline, params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=22050),
                          enable_rtvi=False, enable_turn_tracking=False, idle_timeout_secs=None)
