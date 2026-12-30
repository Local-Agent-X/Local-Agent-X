import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { PreparedAgentRequest } from "../../agent-request/index.js";
import type { ThreatEngine } from "../../threat/threat-engine.js";
import { createLogger } from "../../logger.js";
import { appendSystemPromptSection } from "../../context/system-prompt-builder.js";
import { userAuthoredRequest } from "../../slash-commands.js";

const logger = createLogger("routes.chat.system-prompt");

/**
 * Stable ids for the chat riders appended below. Riders are added AFTER the
 * capability allocator has already shed prompt parts, so they always reach the
 * model — `context/rule-registry.ts` references these ids to say so.
 */
export const CHAT_RIDER_IDS = {
  securityCanary: "security-canary",
  parallelContext: "parallel-context",
  toolCallRequired: "tool-call-required",
} as const;

/**
 * Action verbs that imply "the user just asked you to dispatch a tool, not
 * narrate." Used by Layer 4 (prose-degeneracy detection). Conservative on
 * purpose — false positives turn a polite "could you tell me about X" into
 * a hectoring system message about tool use.
 */
const ACTION_VERB_RE = /\b(navigate|open|click|call|enter|submit|fill|paste|send|post|upload|download|fetch|browse|run|execute|install|deploy|configure|search|find|query|scrape|screenshot|log\s*in|login|sign\s*in|create|delete|update|edit|write|save|read|grep|run)\b/i;

/**
 * Mutate `prepared.systemPrompt` to add:
 *  1. The threat-engine canary block (security: detects prompt-injection by
 *     watching model output for tokens that should never leak).
 *  2. A "PARALLEL CONTEXT" block when background workers are already running
 *     for this session, so the main agent doesn't try to redo their work.
 *  3. Layer 4 — a "TOOL-CALL REQUIRED" block when prior assistant turns have
 *     been prose-only and the current user message implies an action. Breaks
 *     the "I respond in prose" pattern the model can drift into on long
 *     planning conversations.
 *
 * Mutates in place because `runChatViaCanonical` reads
 * `prepared.systemPrompt` directly downstream. If we built a separate local,
 * the canary would never reach the model and `threatEngine.checkOutput`
 * would run against text seeded with a canary the model never saw — false
 * negatives by design.
 */
export async function augmentSystemPrompt(
  prepared: Pick<PreparedAgentRequest, "systemPrompt" | "renderedPromptSections"> & { messages?: ChatCompletionMessageParam[] },
  threatEngine: ThreatEngine,
  sessionId: string,
  currentUserMessage?: string,
): Promise<void> {
  appendSystemPromptSection(prepared, {
    id: CHAT_RIDER_IDS.securityCanary,
    label: "Security Canary",
    type: "dynamic",
    policy: "required",
    spentOn: "system_prompt",
    text: threatEngine.getCanaryBlock(),
  });

  try {
    const { listOpsForSession, getOpTask } = await import("../../ops/session-bridge.js");
    const activeOpIds = listOpsForSession(sessionId);
    if (activeOpIds.length > 0) {
      const taskLines = activeOpIds.map(id => {
        const t = getOpTask(id) || "(unknown task)";
        return `  - ${t.slice(0, 160)}`;
      }).join("\n");
      const parallelContext =
        `\n\n[PARALLEL CONTEXT — ${activeOpIds.length} background worker${activeOpIds.length === 1 ? "" : "s"} active]\n` +
        `These workers are already running for the user. Their progress is NOT in your context — read it with op_status / agent_status when asked. Do NOT try to do their work — they're already on it.\n\n` +
        `Active:\n${taskLines}\n\n` +
        `Respond to the user's CURRENT message normally. If they're asking something unrelated to the worker(s), answer it. If they're asking about a worker's status, check it with op_status / agent_status and report what it says. If they're giving feedback or new instructions for a worker, relay them with agent_redirect / op_redirect — nothing routes them automatically. Speak naturally about the parallel context — like JARVIS would when Tony talks to him while a build is in progress.`;
      appendSystemPromptSection(prepared, {
        id: CHAT_RIDER_IDS.parallelContext,
        label: "Parallel Context",
        type: "dynamic",
        policy: "required",
        spentOn: "system_prompt",
        text: parallelContext,
      });
    }
  } catch (e) {
    logger.warn(`[chat] parallel-worker awareness failed (proceeding without): ${(e as Error).message}`);
  }

  // Layer 4 — prose-degeneracy detector. If the last 3+ assistant turns
  // were prose-only (zero tool calls) AND the current user message has an
  // action verb, the model has likely conditioned itself into a "this is a
  // talking-only chat" pattern. Inject an explicit corrective note so it
  // breaks out and dispatches.
  //
  // Which text each augmentation sees: the canary and parallel-context
  // sections above never read the message. This is the ONLY reader, and it is
  // a classifier ("did the user ask for an action?"), so it must judge what
  // the user AUTHORED. On a slash-command turn `currentUserMessage` is the
  // EXPANDED message — marker + the whole SKILL.md body — and every bundled
  // template carries action verbs of its own ("delete", "write", "run"), so a
  // bare `/senior-engineer` after a planning streak was told a tool call is
  // REQUIRED when the correct move is to ack and ask for input. The
  // methodology still reaches the model through the messages; the classifier
  // only needs the ask. Non-expansions pass through byte-identical.
  const authoredRequest = currentUserMessage ? userAuthoredRequest(currentUserMessage) : currentUserMessage;
  if (authoredRequest && prepared.messages && ACTION_VERB_RE.test(authoredRequest)) {
    const proseStreak = countTrailingProseOnlyAssistantTurns(prepared.messages);
    if (proseStreak >= 3) {
      const toolCallRequired =
        `\n\n[TOOL-CALL REQUIRED THIS TURN]\n` +
        `Your last ${proseStreak} assistant turns produced text only (no tool_use blocks). ` +
        `The current user message contains action language ("${authoredRequest.match(ACTION_VERB_RE)![0]}") ` +
        `— this turn MUST emit a tool_use block, not prose narration.\n\n` +
        `If a required tool is blocked (e.g. plan mode is active), call exit_plan_mode FIRST, ` +
        `then the action tool. Do NOT respond with "<response>" tags, "Tool call: X" prose, ` +
        `or any other narration of what you would do — emit the actual tool_use.`;
      appendSystemPromptSection(prepared, {
        id: CHAT_RIDER_IDS.toolCallRequired,
        label: "Tool Call Required",
        type: "dynamic",
        policy: "required",
        spentOn: "system_prompt",
        text: toolCallRequired,
      });
      logger.info(`[chat] Layer 4 prose-degeneracy nudge injected (streak=${proseStreak}) for sess=${sessionId.slice(0, 16)}`);
    }
  }
}

/**
 * Count the number of trailing assistant messages that have NO tool_calls.
 * Stops at the first assistant message that had a tool_call, or at a
 * non-assistant boundary. Used by Layer 4 to detect the "model is stuck
 * narrating" pattern.
 */
function countTrailingProseOnlyAssistantTurns(messages: ChatCompletionMessageParam[]): number {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const tc = (m as { tool_calls?: unknown[] }).tool_calls;
    if (Array.isArray(tc) && tc.length > 0) return count; // streak broken
    count++;
  }
  return count;
}
