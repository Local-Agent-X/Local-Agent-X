"""Per-WebSocket-connection state: audio buffer, VAD, pipelined TTS queue."""

import asyncio
import json
import os
import time
from typing import Optional

import numpy as np

from .audio import f32_to_b64_int16
from .clones import synth_via_chatterbox, synth_via_voxcpm
from .constants import (
    FINAL_BEAM_SIZE,
    MIC_SR,
    MIN_UTTERANCE_S,
    PARTIAL_INTERVAL_S,
    SILENCE_FRAMES_END,
    SPEECH_FRAMES_START,
    TTS_CHUNK_MS,
    VAD_FRAME,
    VAD_THRESH,
)
from .cuda_bootstrap import log
from .models import _load_tts, _load_vad, _transcribe, pop_stt_fallback


class Session:
    """One per WS connection. Holds the audio buffer, VAD state, and the
    TTS pipeline queue. STT/VAD/TTS models are shared at module level."""

    def __init__(self, ws):
        self.ws = ws
        # Audio accumulator (16kHz mono float32)
        self.audio = np.zeros(0, dtype=np.float32)
        # VAD state machine
        self.in_speech = False
        self.consecutive_speech = 0
        self.consecutive_silence = 0
        self.utterance_start_idx = 0
        self.last_partial_t = 0.0
        # Pipelined TTS: each sentence has a Future that resolves when its
        # Kokoro / Chatterbox processing finishes. The streamer consumes
        # them in arrival order so audio chunks reach the browser in order
        # even though processing happens concurrently. Hides per-call
        # synth latency for sentences 2+ in multi-sentence replies.
        self.tts_order: asyncio.Queue = asyncio.Queue()
        self.tts_results: dict = {}      # sentence_id -> asyncio.Future[(samples, sr, prep_ms) | Exception]
        self.tts_in_flight: dict = {}    # sentence_id -> asyncio.Task (prep)
        self.tts_streamer_task: Optional[asyncio.Task] = None
        # Cap concurrent prep tasks so we don't OOM the GPU on long
        # multi-sentence replies. 3 is comfortable on a 12GB 3060.
        self.tts_prep_sem = asyncio.Semaphore(3)
        self.tts_cancel = False
        # What was last said to the user (stt_context): Whisper's context for what
        # the user says next (models._transcribe).
        self.stt_context = ""
        # The names the user is likely to say (stt_vocab): Handler mode's apps.
        self.stt_vocab: list = []

    async def start_tts_worker(self):
        if self.tts_streamer_task is None or self.tts_streamer_task.done():
            self.tts_streamer_task = asyncio.create_task(self._tts_streamer())

    async def stop_tts_worker(self):
        for task in list(self.tts_in_flight.values()):
            task.cancel()
        self.tts_in_flight.clear()
        if self.tts_streamer_task and not self.tts_streamer_task.done():
            self.tts_streamer_task.cancel()
            try:
                await self.tts_streamer_task
            except asyncio.CancelledError:
                pass

    async def _tts_streamer(self):
        """Pulls sentence IDs in arrival order, awaits their prepared audio,
        and streams audio_chunks. Sentences are processed in parallel by
        _prep_one() but emitted in order here."""
        while True:
            sentence_id = await self.tts_order.get()
            if sentence_id is None:
                continue
            fut = self.tts_results.pop(sentence_id, None)
            if fut is None:
                continue
            if self.tts_cancel:
                await self._send({"type": "audio_done", "id": sentence_id, "ms": 0, "cancelled": True})
                continue
            try:
                samples, sample_rate, prep_ms = await fut
            except asyncio.CancelledError:
                # A cancelled sentence is skipped; only a cancel of this
                # streamer itself (stop_tts_worker) ends it. Ending it on the
                # sentence's cancel left the next reply queued with no one
                # to stream it.
                task = asyncio.current_task()
                if not fut.cancelled() or (task is not None and task.cancelling()):
                    raise
                continue
            except Exception as e:
                await self._send({"type": "error", "message": f"tts: {e}"})
                await self._send({"type": "audio_done", "id": sentence_id, "ms": prep_ms if isinstance(prep_ms, int) else 0, "cancelled": False})
                continue
            await self._stream_audio(samples, sample_rate, sentence_id, prep_ms)

    async def _synth_kokoro(self, text: str, voice: str, speed: float):
        """Built-in Kokoro voice (Lite tier). `voice` must be a Kokoro voice
        id (am_onyx, af_bella, ...), not a cb:-prefixed clone string."""
        loop = asyncio.get_running_loop()
        tts = _load_tts()
        return await loop.run_in_executor(
            None,
            lambda: tts.create(text, voice=voice, speed=speed, lang="en-us"),
        )

    async def _prep_one(self, text: str, sentence_id: int, voice: str, speed: float, fut):
        """Generate audio for one sentence. Three voice routing modes:
          * voice == "vx:<id>"  -> VoxCPM zero-shot clone (Studio-Vox tier,
                                   the primary clone engine) via :7013.
          * voice == "cb:<id>"  -> Chatterbox zero-shot clone (Studio tier,
                                   the backup clone engine) via :7010.
          * else                -> straight Kokoro built-in voice (Lite tier).
        If a clone sidecar is down or errors, falls back to the built-in
        Kokoro voice and tells the client (tts_fallback) — degraded voice
        beats a silent reply, but the user must know.
        Resolves the Future with (samples, sample_rate, prep_ms_int).
        A cancel (barge-in) cancels the Future too: CancelledError is not an
        Exception, so it skipped the handler below and left the Future
        pending, and the streamer, already waiting on it, waited forever.
        Every later reply was queued and never spoken (2026-11-11)."""
        try:
            await self._prep_one_unguarded(text, sentence_id, voice, speed, fut)
        finally:
            if not fut.done():
                fut.cancel()

    async def _prep_one_unguarded(self, text: str, sentence_id: int, voice: str, speed: float, fut):
        async with self.tts_prep_sem:
            t0 = time.time()
            try:
                # Clone chain: vx:<id> → cb:<id> (imported clones share ids,
                # so the same voice can be tried on the backup engine) →
                # built-in Kokoro. Each hop is surfaced via tts_fallback.
                chain = []
                if voice.startswith("vx:"):
                    clone_id = voice.split(":", 1)[1]
                    chain = [("vx:" + clone_id, synth_via_voxcpm),
                             ("cb:" + clone_id, synth_via_chatterbox)]
                elif voice.startswith("cb:"):
                    chain = [(voice, synth_via_chatterbox)]
                if chain:
                    kokoro_voice = os.environ.get("LAX_TTS_VOICE", "am_onyx")
                    samples = sample_rate = None
                    for i, (label, engine) in enumerate(chain):
                        try:
                            samples, sample_rate = await engine(
                                label.split(":", 1)[1], text, sentence_id,
                            )
                            break
                        except Exception as e:
                            nxt = chain[i + 1][0] if i + 1 < len(chain) else kokoro_voice
                            log.warning(
                                f"clone synth ({label}) failed for id={sentence_id} "
                                f"({e}); falling back to {nxt}"
                            )
                            await self._send({
                                "type": "tts_fallback",
                                "id": sentence_id,
                                "from": label,
                                "to": nxt,
                                "reason": str(e)[:300],
                            })
                    if samples is None:
                        samples, sample_rate = await self._synth_kokoro(
                            text, kokoro_voice, speed,
                        )
                else:
                    samples, sample_rate = await self._synth_kokoro(text, voice, speed)
            except Exception as e:
                log.exception(f"tts synth failed for id={sentence_id}")
                if not fut.done():
                    fut.set_exception(e)
                return

            prep_ms = int((time.time() - t0) * 1000)
            if not fut.done():
                fut.set_result((samples, sample_rate, prep_ms))

    async def _stream_audio(self, samples, sample_rate: int, sentence_id: int, prep_ms: int):
        """Emit audio_chunks for already-prepared samples + the audio_done."""
        t0 = time.time()
        if self.tts_cancel:
            await self._send({"type": "audio_done", "id": sentence_id, "ms": prep_ms, "cancelled": True})
            return

        chunk_n = int(sample_rate * (TTS_CHUNK_MS / 1000.0))
        for i in range(0, len(samples), chunk_n):
            if self.tts_cancel:
                break
            chunk = samples[i:i + chunk_n]
            await self._send({
                "type": "audio_chunk",
                "pcm": f32_to_b64_int16(chunk),
                "sr": int(sample_rate),
                "id": sentence_id,
                "final": (i + chunk_n) >= len(samples),
            })
            await asyncio.sleep(0)
        await self._send({
            "type": "audio_done",
            "id": sentence_id,
            "ms": int((time.time() - t0) * 1000),
            "cancelled": self.tts_cancel,
        })

    async def cancel_tts(self):
        self.tts_cancel = True
        for task in list(self.tts_in_flight.values()):
            task.cancel()
        self.tts_in_flight.clear()
        while not self.tts_order.empty():
            try:
                self.tts_order.get_nowait()
            except asyncio.QueueEmpty:
                break
        for fut in self.tts_results.values():
            if not fut.done():
                fut.cancel()
        self.tts_results.clear()
        await asyncio.sleep(0)
        self.tts_cancel = False

    async def queue_tts(self, text: str, sentence_id: int, voice: str, speed: float):
        # Pipelined: kick off prep immediately so it runs concurrently with
        # any prior sentence's playback. Streamer emits results in order
        # via tts_order.
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self.tts_results[sentence_id] = fut
        await self.tts_order.put(sentence_id)
        prep_task = asyncio.create_task(self._prep_one(text, sentence_id, voice, speed, fut))
        self.tts_in_flight[sentence_id] = prep_task
        prep_task.add_done_callback(lambda _t, sid=sentence_id: self.tts_in_flight.pop(sid, None))
        await self.start_tts_worker()

    async def feed_audio(self, pcm_int16: np.ndarray):
        """Append a mic chunk and run VAD on every full 512-sample window."""
        floats = pcm_int16.astype(np.float32) / 32768.0
        self.audio = np.concatenate([self.audio, floats])
        frame_count = (len(self.audio) - self._vad_consumed_until()) // VAD_FRAME
        if frame_count <= 0:
            return
        for _ in range(frame_count):
            base = self._vad_consumed_until()
            frame = self.audio[base:base + VAD_FRAME]
            await self._vad_step(frame)

        now = time.time()
        if self.in_speech and (now - self.last_partial_t) >= PARTIAL_INTERVAL_S:
            self.last_partial_t = now
            await self._emit_partial()

    def _vad_consumed_until(self) -> int:
        return getattr(self, "_vad_consumed_n", 0)

    def _set_vad_consumed(self, n: int):
        self._vad_consumed_n = n

    async def _vad_step(self, frame: np.ndarray):
        # silero-vad's input validator wants a torch tensor even when the
        # underlying inference path is ONNX. We just convert numpy -> torch
        # on the boundary.
        import torch
        vad = _load_vad()
        t = torch.from_numpy(frame)
        prob = float(vad(t, MIC_SR).item())

        speech = prob >= VAD_THRESH
        if speech:
            self.consecutive_speech += 1
            self.consecutive_silence = 0
        else:
            self.consecutive_silence += 1
            self.consecutive_speech = 0

        if not self.in_speech and self.consecutive_speech >= SPEECH_FRAMES_START:
            self.in_speech = True
            # Pre-roll ~300ms for the word onset VAD needed time to confirm
            preroll = int(MIC_SR * 0.3)
            self.utterance_start_idx = max(0, self._vad_consumed_until() - preroll)
            await self._send({"type": "vad_start"})
            self.last_partial_t = time.time()

        elif self.in_speech and self.consecutive_silence >= SILENCE_FRAMES_END:
            self.in_speech = False
            await self._send({"type": "vad_end"})
            await self._emit_final()

        self._set_vad_consumed(self._vad_consumed_until() + VAD_FRAME)

    async def _emit_partial(self):
        if not self.in_speech:
            return
        end_idx = self._vad_consumed_until()
        clip = self.audio[self.utterance_start_idx:end_idx]
        if len(clip) < int(MIN_UTTERANCE_S * MIC_SR):
            return
        loop = asyncio.get_running_loop()
        try:
            text = await loop.run_in_executor(None, lambda: _transcribe(clip, self.stt_context, 1, self.stt_vocab))
        except Exception as e:
            log.warning(f"partial stt failed: {e}")
            return
        await self._notify_stt_fallback()
        if text:
            await self._send({"type": "partial", "text": text})

    async def _emit_final(self):
        end_idx = self._vad_consumed_until()
        clip = self.audio[self.utterance_start_idx:end_idx]
        if len(clip) < int(MIN_UTTERANCE_S * MIC_SR):
            return
        loop = asyncio.get_running_loop()
        t0 = time.time()
        try:
            text = await loop.run_in_executor(None, lambda: _transcribe(clip, self.stt_context, FINAL_BEAM_SIZE, self.stt_vocab))
        except Exception as e:
            await self._send({"type": "error", "message": f"final stt: {e}"})
            return
        await self._notify_stt_fallback()
        ms = int((time.time() - t0) * 1000)
        # Compact the audio buffer — we don't need previous utterance audio
        self.audio = self.audio[end_idx:]
        self._set_vad_consumed(0)
        self.utterance_start_idx = 0
        await self._send({"type": "final", "text": text, "ms": ms})

    async def reset(self):
        self.audio = np.zeros(0, dtype=np.float32)
        self.in_speech = False
        self.consecutive_speech = 0
        self.consecutive_silence = 0
        self.utterance_start_idx = 0
        self._set_vad_consumed(0)
        await self.cancel_tts()

    async def _notify_stt_fallback(self):
        """Surface a GPU→CPU STT drop (models.pop_stt_fallback is one-shot,
        so exactly one session sends exactly one event per process-level
        fallback). Degraded-but-working must be visible, not silent."""
        reason = pop_stt_fallback()
        if reason:
            await self._send({
                "type": "stt_fallback",
                "to": "cpu",
                "reason": reason,
            })

    async def _send(self, msg: dict):
        try:
            await self.ws.send_text(json.dumps(msg))
        except Exception:
            pass
