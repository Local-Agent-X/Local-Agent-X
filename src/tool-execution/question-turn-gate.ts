// A turn the user opened with a question answers it and changes nothing.
//
// The system prompt has said so for months ("Conversation turns are not action
// turns"), and on 2026-12-11 the strongest model broke it: asked whether an
// eval was still running, it edited the eval harness, started a test run and
// re-ran part of the eval, four minutes and 14+ steps after it had the answer
// (question-turn.ts has the record). A rule a model can skip is a request.
// Here it is enforced for every model and provider: on such a turn a call that
// plan mode would refuse is refused (the same predicate, allowedInPlanMode, so
// there is one answer to "does this call change anything"), except a write to
// the agent's own memory (allowedWhileAnswering). The refusal tells the model
// to answer and offer the work as a next step.
//
// A shell command runs when it only reads (`git log`, `ls`, `cat`; plan mode's
// readOnlyShellCall) and is refused otherwise: a model-written command can
// change anything, and one that reader cannot vouch for counts as one that
// does. Live 2026-12-13: "Eta?" about three running workers had its `git log`
// of their branches refused, and the answer was a guess.
//
// An HTTP request runs when it only fetches: a GET, HEAD or OPTIONS that
// saves no file (fetchesOnly). Plan mode's predicate counts every http_request
// as a write, since its row is network-write whatever the method; that row
// stays as it is, because the injection and approval checks read it too and a
// GET's URL can still carry data out. Live 2026-12-17: "Is the sidecar
// running?" had its local health GET refused, and the agent told the owner to
// ask again; every refusal in the log that week was a GET like it.
//
// Whose words open the turn: `op.task`, the message that started it, fixed at
// op creation. A message the user sends while it runs can lift the line ("ok,
// do it"): any mid-turn message that is not itself only a question does. A
// question asked mid-turn into a turn that is doing work never draws the line,
// because the turn was not opened by one.
//
// Only a chat or voice turn a person typed or spoke: a harness- or
// agent-authored task is not someone asking, and background work has no one
// to answer.

import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { CONTINUE, terminate } from "./context.js";
import { USER_HINTS } from "../types.js";
import { blocked } from "../tools/result-helpers.js";
import { readOp } from "../ops/op-store.js";
import { OP_TYPE } from "../ops/op-types.js";
import { readOpMessages } from "../canonical-loop/index.js";
import { isMidTurnMessageRow, MID_TURN_TEXT_PREFIX } from "../canonical-loop/public/message-ids.js";
import { asksOnly } from "./question-turn.js";
import { allowedInPlanMode } from "../tools/plan-tools.js";
import { hasCapability, policyRowOf, requestMethodOf } from "../tool-registry.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tool-execution.question-turn");

const ASKED_BY_A_PERSON: ReadonlySet<string> = new Set([OP_TYPE.chatTurn, OP_TYPE.voiceTurn]);

/** The words of each message the user sent while this op ran, oldest first. */
function midTurnMessages(operationId: string): string[] {
  return readOpMessages(operationId)
    .filter((row) => row.role === "user" && isMidTurnMessageRow(row.messageId))
    .map((row) => {
      const text = (row.content as { text?: unknown } | null)?.text;
      return typeof text === "string" ? text.replace(MID_TURN_TEXT_PREFIX, "") : "";
    });
}

/** True when this op is a turn a person opened with a question and has not
 *  since asked, mid-turn, for something to be done. */
export function isQuestionOnlyTurn(operationId: string | undefined): boolean {
  if (!operationId) return false;
  let op: ReturnType<typeof readOp> = null;
  try { op = readOp(operationId); } catch { return false; /* unreadable op: not known to be a question */ }
  if (!op || !ASKED_BY_A_PERSON.has(op.type)) return false;
  if (op.taskProvenance && op.taskProvenance !== "user") return false;
  // An op read back from disk may carry no task text (an older record, a
  // fixture): no words, no question.
  if (typeof op.task !== "string" || !asksOnly(op.task)) return false;
  return midTurnMessages(operationId).every(asksOnly);
}

const FETCH_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** An HTTP tool's call that only fetches: its method is named a fetch (or the
 *  tool's default is one) and it writes no file. */
export function fetchesOnly(name: string, args: Record<string, unknown>): boolean {
  if (policyRowOf(name)?.kernel !== "http") return false;
  const method = requestMethodOf(name, args);
  return method !== undefined && FETCH_METHODS.has(method) && !hasCapability(name, "workspace-write", args);
}

/** May a turn that answers a question make this call? What plan mode allows
 *  (reads, the step list, ask_user, wrap_up), an HTTP request that only
 *  fetches, and a write to the agent's own memory: a question often tells it
 *  something worth keeping, and its memory is not the user's work. */
export function allowedWhileAnswering(name: string, args: Record<string, unknown>): boolean {
  return allowedInPlanMode(name, args) || fetchesOnly(name, args) || policyRowOf(name)?.memoryWrite === true;
}

/** Refuse a call that would change something on a turn that answers a
 *  question. Called by the resolve phase, after plan mode. */
export function questionTurnGate(ctx: ToolCallContext): PhaseOutcome {
  if (allowedWhileAnswering(ctx.tc.name, ctx.args) || !isQuestionOnlyTurn(ctx.operationId)) return CONTINUE;
  logger.info(`[question-turn] ${ctx.tc.name} refused: the turn answers a question (op ${ctx.operationId})`);
  const result = blocked(
    "BLOCKED: The user asked a question, so this turn answers it and changes nothing: only reads are allowed " +
      "(a shell command runs when it only reads, such as git log, ls, cat or grep with no redirect to a file, " +
      "and an HTTP GET or HEAD runs when it saves no file). " +
      "Answer now from what you have. If doing something would help, offer it in one line and let the user say yes.",
    {
      layer: "question-turn",
      userHint: USER_HINTS.questionTurn,
      recovery: "Write the answer to the user's question; offer the change as a next step instead of making it.",
    },
  );
  return terminate(ctx, { rendered: "model", result, allowed: false });
}
