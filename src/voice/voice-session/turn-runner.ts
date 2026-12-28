// Canonical voice-turn state machine. Both the in-process (Tier-4 / CPU)
// session factory and the GPU (Python sidecar) factory drive this one machine
// instead of carrying their own drifting copies. It owns the per-turn
// lifecycle:
//
//   final transcript → agent_start → runTurn (LLM) → stream deltas to a
//   pluggable speaker → assistant_done / assistant_interrupted → playback-
//   completion bookkeeping (barge-in stays live until the browser ring drains)
//
// Engine specifics are injected so they can't fork again:
//   - TurnSpeaker  — turns streamed text into audio, a sentence at a time
//                    (sentence-chunker.ts).
//   - cancelTts    — stop in-flight synthesis on barge-in.
// The drain signal differs too (in-process: one onIdle; GPU: per-chunk
// audio_done countdown), so each session calls markTtsDrained() when its
// engine reports the TTS queue empty, and the machine schedules the real
// end-of-playback from the samples-shipped estimator.

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { VoiceSessionContext } from "../audio-ws.js";
import type { VoiceTurnRunner } from "./types.js";
import { createUtteranceMedia, type UtteranceMedia } from "./utterance-media.js";
import { createCameraWatch, noteInChat, registerCameraWatch, unregisterCameraWatch, type WatchCheck } from "./camera-watch.js";
import { createSpokenQuestion } from "./spoken-question.js";
import { collapseLoopedRepeats, stripTranscriptNoise } from "../transcript-noise.js";
import { runForSession } from "../../session/private-session.js";

// Continuation merge: a barge-in that lands before the user heard more than
// this much of the reply almost always means "I wasn't done talking", not
// "new topic" — so the NEXT final continues the interrupted turn's utterance
// instead of standing alone (the model was answering only the last fragment).
const CONTINUATION_MAX_HEARD_MS = 2_500;
// The armed continuation expires if no follow-up final arrives in this window.
const CONTINUATION_WINDOW_MS = 30_000;

export const SENTENCE_TERMINATOR = /[.!?]["')\]]?(?=\s|$)/;

const PLAYBACK_TAIL_MS = 250; // grace for browser scheduler / network jitter

interface TurnLogger {
  info(msg: string): void;
  warn(msg: string): void;
}

/** Engine-specific text→TTS pipeline. The machine feeds it streamed deltas
 *  and a final flush; the speaker decides sentence/clause boundaries, pushes
 *  audio to its engine, and tracks whether anything was queued this turn. */
export interface TurnSpeaker {
  /** Reset per-turn buffer + queued state (called at agent_start). */
  reset(): void;
  /** Append a streamed delta; flush completed sentences/clauses to TTS. */
  feed(delta: string): void;
  /** Stream ended cleanly — flush whatever text remains. */
  flushTail(): void;
  /** Did this turn push at least one chunk to TTS? Drives whether the machine
   *  waits for a drain signal or closes the turn immediately. */
  hasQueued(): boolean;
  /** Live count of TTS chunks still synthesizing, when the engine can report
   *  it (GPU). Lets the machine finalize a short reply whose audio drained
   *  before the LLM finished. Omit when the engine has no live count. */
  pendingCount?(): number;
  /** Say this turn in `voice` instead of the session's (a room agent's line on the
   *  call); `reset()` returns to the session's. Omitted, every turn is the session's. */
  useVoice?(voice: string | undefined): void;
}

export interface VoiceTurnMachineDeps {
  ctx: VoiceSessionContext;
  runTurn: VoiceTurnRunner;
  speaker: TurnSpeaker;
  /** Cancel in-flight TTS on barge-in (tts.cancel / bridge.cancelTTS). */
  cancelTts: () => void;
  isClosed: () => boolean;
  /** The client says the reply itself, and reports it (clientSpeech). */
  clientSpeaks?: boolean;
  logger: TurnLogger;
  /** What the user showed the agent, to go with their next words (a fresh holder when
   *  omitted; tests pass one with their own clock). */
  media?: UtteranceMedia;
  /** How a camera watch checks a frame (camera-watch-check.ts unless a test passes one). */
  watchCheck?: WatchCheck;
}

export interface VoiceTurnMachine {
  /** Run a turn from an authoritative final transcript. `sttMs` (when the
   *  engine measured it) rides along on the `final` event + timing log.
   *  `beganAt`: when the user started saying it, where that is known: a
   *  question's answer has to begin after the question (spoken-question.ts). */
  handleFinalTranscript(rawText: string, sttMs?: number, beganAt?: number): Promise<void>;
  /** The utterance that just ended will never be a turn (the engine dropped it
   *  as far-field or too short, or it transcribed to nothing). */
  discardUtterance(reason: string): void;
  /** Barge-in: user spoke during an active reply. No-op when idle. */
  interrupt(): void;
  /** Engine shipped a TTS audio chunk of `ms` playback duration to the browser. */
  noteAudioShipped(ms: number): void;
  /** Engine's TTS queue drained (in-process onIdle / GPU last audio_done). */
  markTtsDrained(): void;
  /** The client started saying the reply itself, or has said all of it. */
  clientSpeech(speaking: boolean): void;
  /** Speak a server-initiated line (op finished / needs input). Speaks now if
   *  idle; otherwise queues and drains at the next turn boundary so it never
   *  cuts off a live reply or the user. */
  speakProactive(text: string, voice?: string): void;
  /** Photos or files the user shared: they go with the next turn. */
  attach: UtteranceMedia["attach"];
  /** The camera's latest frame while it is open on the call; null when it closed. It
   *  goes with the next turn, and to the call's camera watch (camera-watch.ts). */
  setCameraFrame: UtteranceMedia["setCameraFrame"];
  /** The user stopped the camera watch from the phone (its "watching for" indicator). */
  cancelCameraWatch(): void;
  /** Tear down on session close. */
  close(): void;
}

export function createVoiceTurnMachine(deps: VoiceTurnMachineDeps): VoiceTurnMachine {
  const { ctx, runTurn, speaker, cancelTts, isClosed, logger } = deps;
  const sid = ctx.sessionId;
  const media = deps.media ?? createUtteranceMedia();
  // "Tell me when X happens": watches the camera's frames and speaks up on its own.
  const watchCheck: WatchCheck = deps.watchCheck ?? (async (...a) => (await import("./camera-watch-check.js")).checkWatchFrame(...a));
  const watch = createCameraWatch({
    say: (text) => speakProactive(text),
    // A watch outlives the words that started it: the chat may have been made private since.
    check: (...a) => runForSession(sid, () => watchCheck(...a)),
    note: (text) => noteInChat(sid, text),
    onChange: (watching) => { if (!isClosed()) ctx.sendEvent({ type: "camera_watch", watching }); },
  });
  registerCameraWatch(sid, watch);

  let activeTurn: AbortController | null = null;
  let llmDone = false;
  let ttsDrained = false;
  let drainHandled = false;
  let history: ChatCompletionMessageParam[] = [];

  // Proactive utterances (a background op finished / needs input) queued for
  // the SERVER to speak on its own initiative. They never preempt a live turn:
  // if one is in flight they wait here and drain at the next turn boundary, so
  // the agent finishes what it's saying and the user is never cut off.
  const proactiveQueue: Array<{ text: string; voice?: string }> = [];

  // Playback-completion estimator. The engine's drain signal fires when it
  // STOPS synthesizing, but the browser ring still holds 1-3s of buffered
  // audio; clearing activeTurn then would kill barge-in mid-playback. Track
  // samples-shipped to schedule the real end-of-playback.
  let expectedPlaybackEndMs = 0;
  let pendingClearTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-turn timing (relative to agent_start) for the [timing] seam log.
  let turnStartTs = 0;
  let ttftMs = 0;
  let firstAudioMs = 0;

  // Continuation merge state — see the constants at the top of this file.
  // `currentUtterance` is the (possibly already-merged) user text of the
  // active turn; `continuation` is armed by interrupt() when its reply was
  // cut before the user really heard it.
  let currentUtterance = "";
  let continuation: { text: string; at: number } | null = null;

  // A question the turn spoke and is waiting on (a spoken approval): the
  // user's next final is its answer, not a new turn, and their speaking is
  // not a barge-in.
  const question = createSpokenQuestion();
  let clientSaying = false;

  function clearTimer(): void {
    if (pendingClearTimer) { clearTimeout(pendingClearTimer); pendingClearTimer = null; }
  }

  function finishTurn(): void {
    activeTurn = null;
    llmDone = false;
    ttsDrained = false;
    drainHandled = false;
    expectedPlaybackEndMs = 0;
  }

  function interrupt(): void {
    // Speaking to answer the turn's question must not cancel the turn asking it.
    if (isClosed() || !activeTurn || question.waiting()) return;
    logger.info(`[turn] ${sid}: barge-in → interrupting agent`);
    // Heard-time: zero until first audio actually shipped, then wall-clock
    // since it started playing. A reply cut this early means the user was
    // continuing their thought — arm the merge for the next final.
    const heardMs = firstAudioMs === 0 ? 0 : Math.max(0, Date.now() - (turnStartTs + firstAudioMs));
    const continues = ctx.mode !== "dictate" && !!currentUtterance && heardMs < CONTINUATION_MAX_HEARD_MS;
    if (continues) {
      continuation = { text: currentUtterance, at: Date.now() };
      logger.info(`[turn] ${sid}: continuation armed (heard ${heardMs}ms of reply)`);
    }
    clearTimer();
    // A buffered opening must not be spoken after the user cut in (sentence-chunker's timer).
    speaker.reset();
    try { activeTurn.abort(); } catch { /* already settled */ }
    try { cancelTts(); } catch { /* engine already idle */ }
    // Told now, not at the final: the client shows the words being said in the
    // message they carry on, instead of starting a second one.
    ctx.sendEvent(continues ? { type: "tts_interrupt", continues: true } : { type: "tts_interrupt" });
    // The reply ends here, not when the aborted run settles: a run cut off in a
    // tool can take seconds, and an end sent then lands on the turn that
    // replaced it and drops that turn's bubble. A finished reply already said
    // assistant_done.
    if (!llmDone) ctx.sendEvent({ type: "assistant_interrupted" });
    finishTurn();
  }

  function noteAudioShipped(ms: number): void {
    question.stillSpoken();
    const now = Date.now();
    expectedPlaybackEndMs = Math.max(now, expectedPlaybackEndMs) + ms;
    // Floor at 1: 0 is the "no audio yet" sentinel (both here and in the
    // [timing] log), and first audio landing in the same millisecond as turn
    // start must still count as shipped.
    if (activeTurn && firstAudioMs === 0) firstAudioMs = Math.max(1, now - turnStartTs);
  }

  function markTtsDrained(): void {
    if (isClosed() || !activeTurn) return;
    question.spokenAt(Math.max(Date.now(), expectedPlaybackEndMs));
    ttsDrained = true;
    if (!llmDone || drainHandled) return;
    drainHandled = true;
    ctx.sendEvent({ type: "tts_idle" });
    clearTimer();
    const delay = Math.max(0, expectedPlaybackEndMs - Date.now() + PLAYBACK_TAIL_MS);
    pendingClearTimer = setTimeout(() => {
      pendingClearTimer = null;
      if (activeTurn && !isClosed()) {
        finishTurn();
        ctx.sendEvent({ type: "playback_complete" });
        // Turn boundary reached — surface any queued proactive line now.
        tryDrainProactive();
      }
    }, delay);
  }

  // Speak a server-initiated line as a synthetic turn: same speaker, same
  // drain/barge-in machinery as a real reply (so the user can talk over it and
  // it can't corrupt a live turn's speaker buffer). Only entered when idle.
  function runProactiveTurn(text: string, voice?: string): void {
    ctx.sendEvent({ type: "agent_start" });
    const turn = new AbortController();
    // A proactive line is not an answer to a user utterance — interrupting it
    // must never arm a merge with a stale utterance from an earlier turn.
    currentUtterance = "";
    activeTurn = turn;
    llmDone = false;
    ttsDrained = false;
    drainHandled = false;
    turnStartTs = Date.now();
    ttftMs = 0;
    firstAudioMs = 0;
    speaker.reset();
    if (voice) speaker.useVoice?.(voice);
    ctx.sendEvent({ type: "assistant_delta", text });
    speaker.feed(text);
    speaker.flushTail();
    ctx.sendEvent({ type: "assistant_done", text });
    if (!speaker.hasQueued()) {
      ctx.sendEvent({ type: "tts_idle" });
      ctx.sendEvent({ type: "playback_complete" });
      finishTurn();
      tryDrainProactive();
      return;
    }
    llmDone = true;
    if (ttsDrained || (speaker.pendingCount && speaker.pendingCount() === 0)) markTtsDrained();
  }

  function tryDrainProactive(): void {
    if (isClosed() || activeTurn || proactiveQueue.length === 0) return;
    const next = proactiveQueue.shift();
    const text = (next?.text || "").trim();
    if (!text) { tryDrainProactive(); return; }
    logger.info(`[turn] ${sid}: proactive speak (${text.length} chars)${next?.voice ? ` as ${next.voice}` : ""}`);
    runProactiveTurn(text, next?.voice);
  }

  /** Enqueue a line for the agent to speak proactively. Speaks now if idle,
   *  otherwise drains at the next turn boundary. No-op in dictate mode (no
   *  agent TTS there) or once closed. `voice` says it in another voice than the
   *  session's (a room agent's reply), where the engine can. */
  function speakProactive(text: string, voice?: string): void {
    if (isClosed() || ctx.mode === "dictate") return;
    const t = (text || "").trim();
    if (!t) return;
    proactiveQueue.push(voice ? { text: t, voice } : { text: t });
    tryDrainProactive();
  }

  /**
   * An utterance that never becomes a turn still ended: clear its live preview,
   * and when it is what cut off the last reply before the user heard it (an
   * armed continuation), ask for that reply again. Waiting for "the next real
   * final" instead left the user's words unanswered whenever nothing followed:
   * on a speakerphone call the agent's own voice barged in on the next turn, was
   * dropped as far-field, and the call sat on "Listening" (2026-11-05). If the
   * user was in fact still talking, they barge in on the resumed turn and the
   * continuation merges as before.
   */
  function discardUtterance(reason: string): void {
    if (isClosed()) return;
    ctx.sendEvent({ type: "partial", text: "" });
    if (!continuation || activeTurn) return;
    const { text, at } = continuation;
    continuation = null;
    if (Date.now() - at >= CONTINUATION_WINDOW_MS) return;
    logger.info(`[turn] ${sid}: ${reason}; resuming the interrupted utterance`);
    void runAgentTurn(text, text);
  }

  async function handleFinalTranscript(rawText: string, sttMs?: number, beganAt?: number): Promise<void> {
    if (isClosed()) return;
    // Noise gate: Whisper hallucinates stage directions ("(muffled speaking",
    // "[BLANK_AUDIO]") on quiet or cut-off audio. Those must never become a
    // user turn — the agent would answer the garbage ("I didn't catch that")
    // instead of the user's actual words.
    const utterance = collapseLoopedRepeats(stripTranscriptNoise(rawText));
    if (!utterance) {
      if (rawText.trim()) logger.info(`[turn] ${sid}: dropped noise-only final: "${rawText.trim().slice(0, 40)}"`);
      discardUtterance("noise-only final");
      return;
    }
    if (question.waiting()) {
      logger.info(`[turn] ${sid}: answer to the turn's question: "${utterance.slice(0, 40)}"`);
      ctx.sendEvent(sttMs != null ? { type: "final", text: utterance, sttMs } : { type: "final", text: utterance });
      question.heard(utterance, beganAt);
      return;
    }
    if (activeTurn) {
      logger.info(`[turn] ${sid}: ignoring final while turn in progress: "${utterance.slice(0, 40)}"`);
      return;
    }

    // Continuation merge: this final arrived after a barge-in cut a reply the
    // user had barely heard — treat it as the same thought. The model turn
    // runs on the JOINED text; the client is sent the new words marked
    // `continues`, and adds them to the message they carry on.
    let continuationOf: string | undefined;
    if (continuation && Date.now() - continuation.at < CONTINUATION_WINDOW_MS) {
      continuationOf = continuation.text;
      logger.info(`[turn] ${sid}: continuing interrupted utterance (+"${utterance.slice(0, 40)}")`);
    }
    continuation = null;
    const turnText = continuationOf ? `${continuationOf} ${utterance}` : utterance;

    ctx.sendEvent({ type: "final", text: utterance, ...(sttMs != null ? { sttMs } : {}), ...(continuationOf ? { continues: true as const } : {}) });

    // Dictate mode: transcript already delivered via `final`; the client routes
    // it into the textarea. Skip agent_start / runTurn / TTS entirely.
    if (ctx.mode === "dictate") {
      logger.info(`[turn] ${sid}: dictate final, skipping agent/TTS`);
      return;
    }
    await runAgentTurn(turnText, continuationOf, sttMs);
  }

  /** The user's next words as the answer to what `turn` just asked. The question
   *  is spoken first: the model stream is paused on it, so nothing else would
   *  flush the sentence buffer. */
  function awaitAnswer(turn: AbortController, timeoutMs: number, cancel: AbortSignal): Promise<string | null> {
    speaker.flushTail();
    return question.ask(speaker.hasQueued() || deps.clientSpeaks === true, timeoutMs, [turn.signal, cancel]);
  }

  /** The model turn for `turnText`, from agent_start to the playback hand-off.
   *  `continuationOf` is the barged-over utterance it replaces, if any. */
  async function runAgentTurn(turnText: string, continuationOf: string | undefined, sttMs?: number): Promise<void> {
    ctx.sendEvent({ type: "agent_start" });
    // Capture the controller locally. interrupt() aborts it AND nulls the
    // shared `activeTurn` synchronously, so checking `activeTurn?.signal` after
    // the await would read null and misroute an interrupted turn into the
    // success branch — the latent bug in both original forks. The captured
    // `turn` still reports aborted regardless of what `activeTurn` points at.
    const turn = new AbortController();
    activeTurn = turn;
    currentUtterance = turnText;
    llmDone = false;
    ttsDrained = false;
    drainHandled = false;
    turnStartTs = Date.now();
    ttftMs = 0;
    firstAudioMs = 0;
    speaker.reset();

    const attachments = media.forTurn(continuationOf !== undefined);
    try {
      const result = await runTurn({
        text: turnText,
        ...(attachments.length > 0 ? { attachments } : {}),
        continuationOf,
        history,
        sessionId: sid,
        device: ctx.device,
        signal: turn.signal,
        onDelta: (delta) => {
          if (isClosed() || turn.signal.aborted || !delta) return;
          if (ttftMs === 0) ttftMs = Date.now() - turnStartTs;
          ctx.sendEvent({ type: "assistant_delta", text: delta });
          speaker.feed(delta);
        },
        onVisual: (kind, value, durationMs) => {
          if (isClosed()) return;
          ctx.sendEvent({ type: "visual", kind, value, durationMs });
        },
        onCard: (card) => {
          if (isClosed() || turn.signal.aborted) return;
          ctx.sendEvent({ type: "card", card });
        },
        ...(ctx.device === "desktop" ? { onToolStep: (step) => {
          if (!isClosed() && !turn.signal.aborted) ctx.sendEvent(step);
        } } : {}),
        ...(ctx.mode === "dictate" ? {} : { awaitAnswer: (timeoutMs, cancel) => awaitAnswer(turn, timeoutMs, cancel) }),
      });
      question.drop();

      if (turn.signal.aborted) {
        // Barge-in landed mid-turn. runTurn returns updatedHistory whose last
        // assistant row carries `_interrupted: true` (rendered for the model
        // by providers/sanitize.ts) so the next turn keeps the record.
        history = result.updatedHistory;
        if (activeTurn === turn) activeTurn = null;
        return;
      }

      speaker.flushTail();
      history = result.updatedHistory;
      ctx.sendEvent({ type: "assistant_done", text: result.assistantText });
      logger.info(`[timing] ${sid} stt=${sttMs ?? "?"}ms ttft=${ttftMs}ms firstAudio=${firstAudioMs || "pending"}ms llm=${Date.now() - turnStartTs}ms`);

      if (!speaker.hasQueued()) {
        // Empty/short reply queued no audio → no drain signal is coming. Emit
        // the terminal events now so the client resets (canonical behavior —
        // the GPU path already did this; the in-process path used to just null
        // activeTurn, leaving the client without a playback_complete).
        ctx.sendEvent({ type: "tts_idle" });
        ctx.sendEvent({ type: "playback_complete" });
        finishTurn();
        tryDrainProactive();
        return;
      }

      // Hold activeTurn so barge-in stays live until playback drains.
      llmDone = true;
      // If the engine can see its queue already emptied (short reply whose TTS
      // outpaced the LLM), finalize now instead of waiting for a drain signal
      // that already fired.
      if (ttsDrained || (speaker.pendingCount && speaker.pendingCount() === 0)) markTtsDrained();
    } catch (e) {
      question.drop();
      speaker.reset();
      const msg = (e as Error).message || String(e);
      if (turn.signal.aborted) {
        logger.info(`[turn] ${sid}: turn aborted (barge-in)`);
      } else {
        logger.warn(`[turn] ${sid}: turn failed: ${msg}`);
        ctx.sendEvent({ type: "agent_error", message: msg });
      }
      if (activeTurn === turn) activeTurn = null;
    }
  }

  function close(): void {
    watch.close();
    unregisterCameraWatch(sid, watch);
    clearTimer();
    try { activeTurn?.abort(); } catch { /* already settled */ }
    activeTurn = null;
  }

  return {
    handleFinalTranscript, discardUtterance, interrupt, noteAudioShipped, markTtsDrained, speakProactive,
    clientSpeech: (speaking) => {
      if (speaking) question.stillSpoken(); else if (clientSaying) question.spokenAt(Date.now()); else question.onlyShown();
      clientSaying = speaking;
    },
    attach: media.attach,
    setCameraFrame: (frame) => { media.setCameraFrame(frame); watch.onFrame(frame); },
    cancelCameraWatch: () => { watch.cancel(); },
    close,
  };
}
