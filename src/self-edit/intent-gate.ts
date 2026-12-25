/**
 * Layer 1 — intent gate. Sanity-check the self_edit task against the
 * user's most recent message via a small LLM call on the SAME provider+
 * model the chat is currently using (no provider hardcode → no migration
 * tax when switching models). The check returns null on any classifier
 * failure (no creds, timeout, invalid reply after the schema retry), and the
 * gate fails closed on that: without a verdict only an explicit go-ahead
 * runs. With no message from the user there is no permission at all.
 *
 * The gate prompt is intentionally narrow: "does the task match the
 * intent?" rather than open-ended. Yes/no/unsure with a one-line
 * reason. Tiny output, fast classification, low chance of weird drift.
 */

import { z } from "zod";
import { classifySchema } from "../classifiers/schema-output.js";

const TIMEOUT_MS = 8000;

const SHAPE_HINT = `{"verdict": "match" | "mismatch" | "unsure", "reason": "<one short sentence>"}`;

const SYSTEM_PROMPT =
  `You are a sanity-check classifier for self_edit, a destructive tool that modifies the agent's own source code and its own config/ directory ` +
  `(its system prompt and agent rules, which no other tool may write). ` +
  `Decide whether the user's most recent message is actually requesting such a change right now. ` +
  `self_edit should ONLY run when the user is asking for a change to the agent itself: a bug fix, a broken behavior to repair, a missing capability to add, ` +
  `or a change to the agent's own config/.\n\n` +
  `- "match": the user is reporting a bug / broken behavior, or explicitly requesting a code change, a new capability, or a change to the agent's own config/, ` +
  `AND the task addresses it (e.g. user "fix the chat freeze" / "the export button does nothing" / "add a transcribe tool" / ` +
  `"raise the default bash timeout" / "add a rule to your system prompt" → task patches that area).\n` +
  `- "mismatch": the user is NOT requesting a change. This includes asking a question, making an observation about the agent's own prior action, ` +
  `brainstorming / weighing options, or a task on a different topic. Examples that are mismatch: "i don't see the committed change", ` +
  `"did that actually work?", "is that a bug?", "why did it do that?", "launch the installer" (that's a shell command, not a source edit).\n` +
  `- "unsure": genuinely ambiguous — could plausibly be a change request but you can't tell. We FAIL CLOSED on unsure for this destructive tool, ` +
  `so reserve it for when you're truly torn.`;

// Deterministic backstop for the gate in tool.ts. Catches an explicit "yes,
// go ahead" so a flaky/slow classifier can't strand a real go-ahead — the
// affirmative usually answers a pending offer in the PRIOR assistant turn, so
// the classifier (which scores the task against this short reply) may read it
// as "unsure". The go-ahead is the WHOLE message: one or more of these phrases
// and nothing else. Any other word can turn it around ("do it later", "ok
// stop", "yeah no"), and "yes?" asks, so those are the classifier's to judge.
const GO_AHEAD_PHRASE = "(?:yes|yep|yeah|yup|ya|sure|ok|okay|k|go ahead|go for it|go|please do|do it|ship it|send it|make it so|proceed|continue|fix it|land it|get it done)";
const AFFIRMATIVE_GO_AHEAD = new RegExp(
  `^(?:please )?${GO_AHEAD_PHRASE}(?:(?: ?[,.!] ?| )(?:please )?${GO_AHEAD_PHRASE})*(?:,? please)?(?:\\.|!+)?$`, "i");

export function isAffirmativeGoAhead(msg: string): boolean {
  return AFFIRMATIVE_GO_AHEAD.test(msg.trim().replace(/\s+/g, " "));
}

export interface IntentVerdict {
  verdict: "match" | "mismatch" | "unsure";
  reason: string;
}

// `verdict` is the load-bearing field — strict enum (an off-vocabulary value
// gets classifySchema's single retry, then null → the caller's fallback).
// `reason` keeps the old parser's tolerance: any value stringifies, missing
// becomes "" — a good verdict must not be discarded over a sloppy reason.
const VerdictSchema = z
  .object({
    verdict: z.enum(["match", "mismatch", "unsure"]),
    reason: z.unknown().optional(),
  })
  .transform((obj): IntentVerdict => ({
    verdict: obj.verdict,
    reason: String(obj.reason || "").slice(0, 200),
  }));

export async function checkSelfEditIntent(
  task: string,
  lastUserMessage: string,
  lastAssistantMessage: string,
  /** Test seam — forwarded to classifySchema (see its `_llm` doc). */
  _llm?: (systemPrompt: string, userPrompt: string) => Promise<string | null>,
): Promise<IntentVerdict | null> {
  const userBlock =
    `User's most recent message:\n"""${lastUserMessage.slice(0, 600)}"""\n\n` +
    (lastAssistantMessage ? `Most recent assistant text:\n"""${lastAssistantMessage.slice(0, 400)}"""\n\n` : "") +
    `self_edit task being submitted:\n"""${task.slice(0, 600)}"""\n\n` +
    `Classify per the system rules. JSON only.`;

  return classifySchema<IntentVerdict>({
    category: "self-edit-intent",
    role: "review",
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: userBlock,
    schema: VerdictSchema,
    shapeHint: SHAPE_HINT,
    timeoutMs: TIMEOUT_MS,
    _llm,
  });
}

/** The last exchange the gate judges the task against (internal-args.ts
 *  lastTurnOf). `approved`: the owner said yes to this exact call from the
 *  inbox (userGrantOf), which runs with no conversation around it. */
export interface SelfEditLastTurn { user: string; assistant: string; fromOutside: boolean; approved?: boolean }

/**
 * Why self_edit refuses this task, by the gate in tool.ts (layer 1), or null
 * when it may run. Fails closed: only a "match", or an explicit go-ahead the
 * classifier does not call off-topic, lets it through. A turn someone else's
 * message opens (another Agent X's, an approved app's) is refused outright:
 * the user asked for nothing, so there is nothing to match. So is a call with
 * no message from the user: none was said, or the caller could not say which.
 */
export async function selfEditIntentRefusal(task: string, turn: SelfEditLastTurn, onProgress: (message: string) => void): Promise<string | null> {
  if (turn.fromOutside) {
    return "BLOCKED — the newest message in this chat came from outside this app (another Agent X, or an app on this computer), not from the user.\n\n" +
      "self_edit changes the agent's own code and config/, so it runs only on the user's own request. Tell them what you would change; they can ask for it themselves.";
  }
  const lastUserMessage = turn.user;
  if (!lastUserMessage) {
    if (turn.approved) return null;
    return "BLOCKED — there is no message from the user asking for this change: their newest message has no words in it, or none came with this call.\n\n" +
      "self_edit changes the agent's own code and config/, so it runs only on the user's own request. Reply in plain text: tell the user what you'd change and ask if they want it, " +
      "then wait for their go-ahead before calling self_edit again.";
  }
  onProgress("Verifying intent against your last message…");
  const affirmative = isAffirmativeGoAhead(lastUserMessage);
  let verdict: IntentVerdict | null = null;
  try {
    verdict = await checkSelfEditIntent(task, lastUserMessage, turn.assistant);
  } catch { /* classifier unavailable — handled by the fail-closed branch below */ }

  // Allow on a clear "match", or on an explicit go-ahead unless the
  // classifier positively says the task is off-topic.
  if (verdict?.verdict === "match" || (affirmative && verdict?.verdict !== "mismatch")) return null;
  const userQuote = `"${lastUserMessage.slice(0, 200)}${lastUserMessage.length > 200 ? "..." : ""}"`;
  const taskQuote = `"${task.slice(0, 200)}${task.length > 200 ? "..." : ""}"`;
  if (verdict?.verdict === "mismatch") {
    return `BLOCKED — the self_edit task doesn't match what the user is asking for.\n\n` +
      `User's most recent message: ${userQuote}\n` +
      `Self_edit task you submitted: ${taskQuote}\n` +
      `Reason: ${verdict.reason}\n\n` +
      `If the user wants the change you described, they need to ask for it explicitly. ` +
      `If you misread their intent, use a different tool. ` +
      `Common misroutes: "install / launch installer" → bash with winget/brew/apt, "run command" → bash, "edit workspace file" → edit, "change a setting" → the \`setting\` tool.`;
  }
  // unsure, or classifier unavailable — the user's last message isn't a
  // clear request to change source. Don't mutate on a guess; confirm.
  return `BLOCKED — the user's latest message isn't a clear go-ahead to modify the agent's source code or config/.\n\n` +
    `User's most recent message: ${userQuote}\n` +
    `Self_edit task you were about to run: ${taskQuote}\n\n` +
    `self_edit changes the agent's own code and config/, so it only runs on an explicit request (a bug to fix, ` +
    `a capability to add, a change to its system prompt or agent rules) or a direct "yes, go ahead". This looked like a question, an observation, ` +
    `or open brainstorming. Reply in plain text — tell the user what you'd change and ask if they ` +
    `want it — then wait for their go-ahead before calling self_edit again.`;
}
