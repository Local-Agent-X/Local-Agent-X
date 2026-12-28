// Public types crossing the voice-session boundary. The agent's
// turn-runner closure is plumbed through createVoiceSessionFactory so
// the voice pipeline doesn't depend on the chat or canonical-loop
// directly — the host wires them together at boot.

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { VoiceAttachment } from "../audio-ws.js";
import type { VoiceDevice } from "../../channel-context.js";

/** One tool call of a spoken turn starting or ending, as the page's status line
 *  names it (server/voice-tool-steps.ts makes them, credentials masked). */
export type VoiceToolStep =
  | { type: "tool_start"; toolName: string; toolCallId?: string; args: Record<string, string | number | boolean> }
  | { type: "tool_end"; toolName: string; toolCallId?: string };

export interface VoiceTurnInput {
  text: string;
  /** What the user showed the agent with these words (utterance-media.ts). */
  attachments?: VoiceAttachment[];
  /** Set when this turn CONTINUES a barged-over turn: the previous user
   *  utterance whose reply was cut almost immediately after it started.
   *  `text` already includes it as a prefix. The host should retract the
   *  interrupted turn's rows (user + partial reply) from durable history so
   *  the merged turn replaces them instead of duplicating the words. */
  continuationOf?: string;
  history: ChatCompletionMessageParam[];
  /** The device the call runs on (VoiceSessionContext.device). */
  device: VoiceDevice;
  onDelta: (text: string) => void;
  /** Forwarded by the agent when it calls voice_visual — bridges the
   *  tool's side-effect event back to the WebSocket so the browser can
   *  morph particles. Optional; if omitted the visualizer is silent. */
  onVisual?: (kind: "emoji" | "text" | "shape" | "mood", value: string, durationMs: number) => void;
  /** A card the agent showed (show_card's metadata.card): drawn in the chat, not spoken. */
  onCard?: (card: Record<string, unknown>) => void;
  /** A tool call started or ended: what the turn is doing, for the screen. Set on
   *  the desktop only; the phone's contract has no such frame. */
  onToolStep?: (step: VoiceToolStep) => void;
  /** Wait for the user's next words as the answer to a question the turn just
   *  spoke (a spoken approval): they do not start a turn and do not barge in.
   *  Resolves to "" for words that answer nothing: they began before the
   *  question had been said in full (spoken-question.ts).
   *  Resolves null when the window closes, the turn ends, or `cancel` fires. */
  awaitAnswer?: (timeoutMs: number, cancel: AbortSignal) => Promise<string | null>;
  signal: AbortSignal;
  sessionId: string;
}

export interface VoiceTurnResult {
  assistantText: string;
  updatedHistory: ChatCompletionMessageParam[];
}

export type VoiceTurnRunner = (input: VoiceTurnInput) => Promise<VoiceTurnResult>;

/** Secret lookup injected from the host (so voice-session doesn't need a
 *  hard dep on the secrets-store module). Returns the decrypted value or
 *  empty string when missing. The cloud STT path needs this — the API
 *  key lives in the encrypted store, not in process.env. */
export type SecretLookup = (name: string) => string;
