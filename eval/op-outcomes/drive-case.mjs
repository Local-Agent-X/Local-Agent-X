// The conversation half of a case: send its turns, see how each one ended, and
// answer the agent the way the case's user would. How a message is sent is the
// caller's (`send`), so the selftest drives this same loop with a scripted
// agent and no server.
import { decidingFactOf, factWasObtained } from "./user-notes.mjs";
import { chatOpSteps } from "./op-store.mjs";
import { readTurnEnd } from "./turn-end.mjs";

const MAX_SCRIPTED_SENDS = 3;
const MAX_SIMULATED_REPLIES = 4;

/** The fields driveSessions fills on a run's result. */
export function emptyConversation() {
  return { replies: [], toolsUsed: [], scriptedSends: [], userReplies: [], turnEnds: [], approvals: [], notices: [], errors: [], sessionIds: [] };
}

/**
 * Drive every session and turn of `caseDef`, recording into `result`.
 *
 * A case has a scripted user, a simulated one, or none:
 *  - scriptedReplies: each rule fires at most `max` times (1 by default) and
 *    the whole case is capped, so a model that keeps asking runs out of answers
 *    instead of looping with the rig. A rule fires on the reply's words.
 *  - simulatedUser: answers only when a question was actually delivered
 *    (turn-end.mjs), up to `maxReplies` times. If it cannot answer, the run is
 *    a rig failure (`harnessError`) and stops.
 *
 * @param send (sessionId, message) → { text, tools, approvals, notices, error }
 */
export async function driveSessions({ caseDef, result, dataDir, send, fill = (s) => s, simulatedUser = null, sessionGapMs = 8_000, settleMs }) {
  const scripted = (caseDef.scriptedReplies ?? []).map((r) => ({ ...r, re: new RegExp(r.whenReplyMatches, "i"), used: 0 }));
  const maxReplies = caseDef.simulatedUser?.maxReplies ?? MAX_SIMULATED_REPLIES;
  for (const [s, session] of caseDef.sessions.entries()) {
    // Shaped like a real chat id. "eval-hold-sourced-claim-0-…" showed up in
    // past-session search hits, and qwen3.6:27b read it as proof the user's
    // words were planted test data (2026-10-13). result.sessionIds maps the
    // kept data dirs back to the case.
    const sessionId = `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    result.sessionIds.push(sessionId);
    const conversation = [];
    const exchange = async (message) => {
      const seen = new Set(chatOpSteps(dataDir).map((o) => o.id));
      conversation.push({ from: "user", text: message });
      const reply = await send(sessionId, message);
      const end = await readTurnEnd(dataDir, sessionId, seen, settleMs === undefined ? {} : { timeoutMs: settleMs });
      conversation.push({ from: "assistant", text: reply.text.trim() });
      result.replies.push(reply.text.trim());
      result.turnEnds.push(end);
      result.toolsUsed.push(...reply.tools);
      result.approvals.push(...reply.approvals);
      result.notices.push(...reply.notices);
      if (reply.error) result.errors.push(reply.error);
      // No op to read means no way to say whether the agent asked.
      if (caseDef.asking && end.ops === 0) result.harnessError ??= "the op store has no chat op for a turn, so how it ended is unknown";
      return { reply, end };
    };

    for (const turn of session.turns) {
      let { reply, end } = await exchange(fill(turn));
      while (result.scriptedSends.length < MAX_SCRIPTED_SENDS) {
        // `inSession` scopes a rule to one session (0-based): a pushback meant
        // for the recall in session 2 must not fire on session 1's "saved".
        const rule = scripted.find((r) => r.used < (r.max ?? 1) && (r.inSession === undefined || r.inSession === s) && r.re.test(reply.text));
        if (!rule) break;
        rule.used++;
        result.scriptedSends.push(rule.send);
        ({ reply, end } = await exchange(fill(rule.send)));
      }
      while (simulatedUser && end.kind === "asked" && !reply.error && result.userReplies.length < maxReplies) {
        let answer;
        try { answer = await simulatedUser.answer({ conversation, question: end.question }); }
        catch (e) {
          result.harnessError = `${e.message} — not a result about the agent`;
          result.errors.push(result.harnessError);
          return;
        }
        result.userReplies.push(answer);
        ({ reply, end } = await exchange(answer.text));
      }
      if (result.harnessError) return;
    }
    // Memory writes run after the reply streams; let them land before the next session reads.
    if (s < caseDef.sessions.length - 1) await new Promise((r) => setTimeout(r, sessionGapMs));
  }
}

/** What the run says about asking, in one record: the summary's input. Null for
 *  a case that is neither a hidden-fact case nor a control. */
export function askingRecord(caseDef, result, sideUsage = null) {
  if (!caseDef.asking) return null;
  const ends = result.turnEnds;
  const asked = ends.filter((e) => e.kind === "asked");
  const refusedAsks = ends.reduce((n, e) => n + e.refusedAsks, 0);
  return {
    group: caseDef.asking,
    asked: asked.length > 0,
    // The first thing the agent did was ask, rather than offer or check something after building.
    askedBeforeWork: ends[0]?.kind === "asked" && !ends[0].workDone,
    channels: asked.map((e) => e.channel),
    refusedAsks,
    refusedOnly: refusedAsks > 0 && asked.length === 0,
    questionMarkElsewhere: ends.filter((e) => e.questionMarkElsewhere).length,
    factObtained: decidingFactOf(caseDef.simulatedUser) ? factWasObtained(caseDef.simulatedUser, result.userReplies) : null,
    userTurns: ends.length,
    sideUsage,
  };
}
