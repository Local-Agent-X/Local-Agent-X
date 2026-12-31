/**
 * A chat's next summary, written while the chat is idle.
 *
 * When a turn ends with the conversation near the size it is folded at, the
 * summary is written then (context-manager/checkpoint-history.ts
 * prepareCheckpoint), so the message that crosses the line does not wait for
 * it. It is work nobody asked for, so the chat is not shown as being compacted.
 *
 * On a model that serves one request at a time it has two more manners:
 *   - it waits for the model's conversation to go quiet, like other side work
 *     (local-runtimes/conversation-quiet.ts): sent at once, it would replace
 *     the prompt the next message reuses, and that message would wait instead;
 *   - it is given up the moment any turn starts (summariesMakeWay), so a
 *     message never queues behind it.
 */
import type { Session } from "../../types.js";
import { prepareCheckpoint } from "../../context-manager/checkpoint-history.js";
import { writesAheadMidTask } from "../../context-manager/prepared-summary.js";
import { runAsSideWork, whenConversationQuiet } from "../../local-runtimes/conversation-quiet.js";
import { slotsForModel } from "../../local-runtimes/local-runtime-slots.js";
import { resolveProviderContext } from "../../providers/resolve-provider-context.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { runForSession } from "../../session/private-session.js";
import { createLogger } from "../../logger.js";
import { conversationSizing } from "./turn-history.js";

const logger = createLogger("agent-request.summary-while-idle");

interface IdleSummary {
  stop: AbortController;
  /** A turn may run beside it. False until its models are known to allow that. */
  besideTurns: boolean;
}

/** Each chat's, while it is being written. */
const writing = new Map<string, IdleSummary>();

/** A turn on this chat just ended on `ranOn`: write its next summary if it is near due. */
export function writeSummaryWhileIdle(session: Pick<Session, "id" | "messages" | "compactionCheckpoint">, ranOn: { provider: string; model: string }): void {
  const { id, compactionCheckpoint } = session;
  const rows = [...session.messages];
  writing.get(id)?.stop.abort();
  const idle: IdleSummary = { stop: new AbortController(), besideTurns: false };
  writing.set(id, idle);
  void runForSession(id, () => writeIt(id, rows, compactionCheckpoint, ranOn, idle))
    .catch((e) => logger.warn(`summary ahead of ${id.slice(0, 16)} failed: ${(e as Error).message}`))
    .finally(() => { if (writing.get(id) === idle) writing.delete(id); });
}

async function writeIt(
  sessionId: string,
  rows: Session["messages"],
  compactionCheckpoint: Session["compactionCheckpoint"],
  ranOn: { provider: string; model: string },
  idle: IdleSummary,
): Promise<void> {
  const { signal } = idle.stop;
  // The summarizer follows the settings, which a chat with a model of its own need not.
  const summarizer = await resolveProviderContext();
  if (!summarizer || signal.aborted) return;
  idle.besideTurns = writesAheadMidTask(ranOn.provider) && writesAheadMidTask(summarizer.provider);
  const { windowTokens, ...sizing } = await conversationSizing(sessionId, ranOn);
  const { model } = summarizer;
  const holdUntil = summarizer.provider === "local"
    ? async (stop: AbortSignal) => { const slots = await slotsForModel(model); await runAsSideWork(() => whenConversationQuiet(model, slots, stop)); }
    : undefined;
  await prepareCheckpoint(sanitizeHistory(rows), { compactionCheckpoint }, windowTokens, { ...sizing, sessionId, signal, holdUntil });
}

/** A turn is starting, or the user asked for a compact: every summary that
 *  could stand in its way is given up. One already written is kept. */
export function summariesMakeWay(): void {
  for (const [id, idle] of writing) {
    if (idle.besideTurns) continue;
    idle.stop.abort();
    writing.delete(id);
  }
}
