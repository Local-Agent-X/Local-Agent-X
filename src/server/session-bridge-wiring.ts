import type { SessionStore } from "../memory/index.js";

/** Provider matrix + session bridge bootstrap. Canonical-loop ops run
 *  in-process and don't need a worker pool; the session bridge owns the
 *  session-to-op binding used by op_status / sidebar wiring. */
export async function wireSessionBridge(sessionStore: Pick<SessionStore, "load" | "stampOf">): Promise<void> {
  const { bootstrapProviderMatrix } = await import("../ops/provider-matrix.js");
  const { initSessionBridge, setSessionMessageReader, setVoiceProactiveSpeaker } = await import("../ops/session-bridge.js");
  const { speakToActiveVoice } = await import("../voice/proactive-registry.js");
  bootstrapProviderMatrix();
  initSessionBridge();
  // Context relay: a delegated worker is seeded with the originating session's
  // recent turns so it isn't blind to what the user actually meant. Without
  // this, op_submit_async handed workers only the task string (e.g. "set up an
  // agent") with empty recentTurns, and the worker had to guess or bail.
  setSessionMessageReader((sessionId: string) => {
    try {
      return sessionStore.load(sessionId)?.messages ?? [];
    } catch { return []; }
  }, (sessionId) => {
    try {
      return sessionStore.stampOf(sessionId);
    } catch { return undefined; /* cannot tell: the chat is read */ }
  });

  // Proactive voice narration: lets the op-completion path speak a line into an
  // active voice session at its next turn boundary (never cutting off a reply).
  setVoiceProactiveSpeaker(speakToActiveVoice);
}
