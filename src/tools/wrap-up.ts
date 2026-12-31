/**
 * wrap_up — the agent's close of a turn that did work: its closing answer (what changed,
 * how it was checked, what is not done or not verified) and, when the next move is the
 * user's, one short question with one or two answer buttons. The chat draws the recap as
 * the reply's last paragraph and the question below it, on the desktop and the phone,
 * from the tool result's `metadata.wrapUp` (live and from history, like show_card's
 * card). A button only sends its words as the user's next message.
 *
 * The recap IS the closing answer, not a box beside one. Asked for both, the model wrote
 * only the box: across the 2026-11-17 parity battery a code reply's last prose was a
 * mid-task line ("Edits are in. Now the type-check."), and the result lived in a recap
 * capped at 400 characters. Claude Code's closing answer averaged about 1,340.
 *
 * A succeeded call ends the turn (its row's `closesTurn`, turn-loop/silent-tool-check.ts):
 * it goes out in the same response as the final answer, not as a step of its own.
 *
 * It also completes the step in progress on the session's step list (task-tools.ts):
 * the turn is over. Two cases keep the list honest:
 *
 *  - Steps of this request still pending, and no question. The open-steps gate
 *    reads a turn that ends in prose, and a turn that ends here never reaches
 *    it, so the close itself is refused, once per set of open steps, naming
 *    them: the agent carries on, or closes again saying what stops it. A call
 *    with an `ask` is not refused: it ends the turn on the question
 *    (turn-loop/ask-user-terminal.ts, through the row's `asksUser`) and the
 *    pending steps wait for the answer.
 *  - Background work this chat started is still running. Nothing is refused:
 *    waiting for it is the right way to end the turn. And the step that was in
 *    progress when the work was handed off is that work, so it stays in
 *    progress, not ticked. A chat that handed "install the APK" to a worker
 *    closed its turn, and the list showed the install done with nothing
 *    installed (Label Check Sol, 2026-11-26).
 *
 * The recap, the question and its buttons are shown whole or not at all
 * (shared/uncut-text.ts). The recap used to be cut at 1,500 characters
 * without a word to the agent: a plan put up for approval ended mid-row, at
 * scenario 9 of 13, with the build plan under it gone (Shop Helper, 2026-11-28).
 * An over-long recap is now refused, and a document the user is asked to read
 * (a plan, a spec) goes in `open`: the chat opens it beside the conversation,
 * in the side panel's Overview, where all of it can be read.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ToolDefinition, ToolResult } from "../types.js";
import { confineToDir } from "../security/layer/file-access.js";
import { sessionWorkRootOf } from "../workspace/paths.js";
import { noteIsNotTheirYes } from "../harness-text.js";
import { operationIdOf, sessionIdOf } from "../tool-execution/internal-args.js";
import { overLimitRefusal, uncutText } from "./shared/uncut-text.js";
import { opForbidsCapability, planModeForbidsCapability } from "../canonical-loop/public/plan-ledger.js";
import { closingTextAdvice, deadEndClose, deadEndCloseRefusal, narrationPromisesFollowup } from "../canonical-loop/public/follow-up.js";
import { isInteractiveHostOpType, readOp } from "../ops/op-store.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import {
  claimFailedStepsPush, FAILED_STEPS_ADVICE, failedStepsMarkedSince, finishCurrentStep, getOpenTasksForSession, markOpenSetPushed,
  openSetAlreadyPushed, pendingStepsWorkedSince,
} from "./task-tools.js";

/** The recap as the clients draw it (metadata.wrapUp; agentxos progress.ts). */
export interface WrapUp {
  recap: string;
  ask?: string;
  actions?: string[];
  /** A markdown document in the chat's project, relative to its folder, that
   *  the desktop chat opens beside the conversation. */
  open?: string;
}

/** Room for a closing answer, not a document. */
export const RECAP_MAX_CHARS = 3000;
/** Room for a question that says what each answer does; the detail goes in the recap. */
export const ASK_MAX_CHARS = 300;
export const ACTION_MAX_CHARS = 40;
const MAX_ACTIONS = 2;


/** The recap the arguments describe; null without one. Buttons need a question. */
export function wrapUpOf(args: Record<string, unknown>): WrapUp | null {
  const recap = typeof args.recap === "string" ? args.recap.trim() : "";
  if (!recap) return null;
  const wrap: WrapUp = { recap };
  const ask = uncutText(args.ask);
  if (!ask) return wrap;
  wrap.ask = ask;
  const actions = (Array.isArray(args.actions) ? args.actions : []).map(uncutText).filter(Boolean);
  if (actions.length > 0) wrap.actions = actions;
  return wrap;
}

/**
 * A turn's closing answer as text, for a surface that cannot draw the recap
 * box: a messaging bridge, voice, an app page. Read from a successful
 * wrap_up's `tool_end` (its metadata.wrapUp); null for any other event. The
 * question, when there is one, follows the recap with its buttons spelled out
 * as the answers to send back, since those surfaces have no buttons.
 *
 * A turn that answered only in its recap streams no text. Before this, such a
 * surface built its reply from the stream alone and sent "Done." (2026-12-01:
 * about half of the Claude and Codex turns in the op-outcomes battery).
 */
export function closingAnswerOf(event: { type: string; toolName?: string; metadata?: unknown }): string | null {
  if (event.type !== "tool_end" || event.toolName !== "wrap_up") return null;
  const wrap = (event.metadata as { wrapUp?: Partial<WrapUp> } | undefined)?.wrapUp;
  const recap = typeof wrap?.recap === "string" ? wrap.recap.trim() : "";
  if (!recap) return null;
  const ask = typeof wrap?.ask === "string" ? wrap.ask.trim() : "";
  if (!ask) return recap;
  const actions = Array.isArray(wrap?.actions) ? wrap.actions.filter((a): a is string => typeof a === "string" && a.trim() !== "") : [];
  return `${recap}\n\n${ask}${actions.length > 0 ? ` (${actions.join(" / ")})` : ""}`;
}

/** The refusal for a recap too long to show whole; null when it fits. */
function tooLongRefusal(recap: string): string | null {
  if (recap.length <= RECAP_MAX_CHARS) return null;
  return (
    `Not shown: the recap is ${recap.length} characters and the limit is ${RECAP_MAX_CHARS}; a cut one would end mid-sentence. ` +
    "The recap is your closing answer, not the document. If it is long because it carries a plan, a spec or a list the user " +
    "must read, write that to a markdown file in the project and pass its path in `open`: it opens beside the chat, where " +
    "they read all of it. Then call wrap_up again with a recap that says what the document is, what you decided, and what you need from them."
  );
}

/** The refusal for a question or buttons that cannot be shown as written; null when they can. */
function questionRefusal({ ask, actions = [] }: WrapUp): string | null {
  if (actions.length > MAX_ACTIONS) {
    return `Not shown: ${actions.length} buttons, and the box holds ${MAX_ACTIONS}. Keep the ${MAX_ACTIONS} likeliest answers in \`actions\` and name any other choice in \`ask\`: the user can also type an answer. Then call wrap_up again.`;
  }
  return overLimitRefusal([
    { name: "ask", value: ask, max: ASK_MAX_CHARS },
    ...actions.map((value, i) => ({ name: `actions[${i}]`, value, max: ACTION_MAX_CHARS })),
  ]);
}

/**
 * The document `open` names, relative to the chat's folder with forward
 * slashes (what GET /api/session-folder/doc serves), or why it cannot be
 * opened.
 */
function documentToOpen(open: unknown, sessionId: string): { path: string } | { error: string } | null {
  const asked = typeof open === "string" ? open.trim() : "";
  if (!asked) return null;
  const root = sessionWorkRootOf(sessionId);
  if (!root) return { error: "`open` shows a document from this chat's project folder, and this chat has none. Leave `open` out and put what the user must read in the recap." };
  const file = asked.toLowerCase().endsWith(".md") ? confineToDir(root, asked) : null;
  if (!file || !existsSync(file)) return { error: `\`open\` takes a markdown file inside ${root}; "${asked}" is not one that exists there. Write the document first, or fix the path.` };
  return { path: relative(realpathSync(root), file).split(sep).join("/") };
}

/** The documents a project's owner is asked to approve, the first to open first. */
const DOCUMENTS_PUT_UP = ["spec/plan.md", "spec/product.md"];

/**
 * The plan or spec this request wrote, when the close asks the owner to decide
 * and names no document: the one they are deciding on, opened beside the chat.
 * A build put its plan up for approval with the question and buttons only, and
 * the owner had nowhere to read it but the files on disk (habit-tracker,
 * 2026-12-15). Read from the files' write times, not the recap's words.
 */
function documentPutUp(sessionId: string, since: string | undefined): string | undefined {
  const root = sessionWorkRootOf(sessionId);
  const from = since ? Date.parse(since) : NaN;
  if (!root || Number.isNaN(from)) return undefined;
  return DOCUMENTS_PUT_UP.find((doc) => {
    try { return statSync(join(root, doc)).mtimeMs >= from; } catch { return false; }
  });
}

/** When each piece of background work this chat started and has not seen end
 *  was submitted: every live op bound to the session but the host turns (the
 *  one making this call among them). */
function liveBackgroundWork(sessionId: string): string[] {
  return listOpsForSession(sessionId)
    .map((id) => readOp(id))
    .filter((op): op is NonNullable<typeof op> => !!op && (op.status === "running" || op.status === "pending") && !isInteractiveHostOpType(op.type))
    .map((op) => op.createdAt);
}

/**
 * The refusal for a close that leaves this request's own steps unstarted, or
 * null when the close stands: the steps are an earlier request's, the agent
 * was already told about exactly this set, or the user forbade the work (a
 * push toward a call the pre-dispatch gate will deny only burns a turn).
 */
function openStepsRefusal(sessionId: string, opId: string | undefined): string | null {
  const op = opId ? readOp(opId) : null;
  if (!op) return null;
  if (opForbidsCapability(op.id, "workspace-write") || planModeForbidsCapability(sessionId, "workspace-write")) return null;
  const pending = pendingStepsWorkedSince(sessionId, op.startedAt ?? op.createdAt);
  if (pending.length === 0) return null;
  const open = getOpenTasksForSession(sessionId);
  if (openSetAlreadyPushed(sessionId, open)) return null;
  markOpenSetPushed(sessionId, open);
  const list = pending.map((t, i) => `${i + 1}. ${t.description}`).join("\n");
  return (
    `Not closed: ${pending.length} step${pending.length === 1 ? "" : "s"} of your plan ${pending.length === 1 ? "has" : "have"} not been started:\n\n${list}\n\n` +
    "wrap_up ends a turn whose work is done. Carry on with the next open step now. If the user's own words rule out " +
    "any of these steps, don't do those: call wrap_up again, quote those words in the recap and list the steps as not done. If a step is already finished, " +
    "mark it with update_plan. If a step is blocked, or is the user's to do, call wrap_up again and say so in the recap " +
    "(or put the decision in `ask`): that call will close the turn. " + noteIsNotTheirYes("either")
  );
}

/**
 * The refusal for a close that leaves steps this request marked failed, once
 * per request and never after another refusal; null when the close stands.
 */
function failedStepsRefusal(sessionId: string, opId: string | undefined): string | null {
  const op = opId ? readOp(opId) : null;
  if (!op) return null;
  if (opForbidsCapability(op.id, "workspace-write") || planModeForbidsCapability(sessionId, "workspace-write")) return null;
  const failed = failedStepsMarkedSince(sessionId, op.startedAt ?? op.createdAt);
  if (failed.length === 0 || !claimFailedStepsPush(op.id)) return null;
  const list = failed.map((t, i) => `${i + 1}. ${t.description}`).join("\n");
  return (
    `Not closed: your plan marks ${failed.length === 1 ? "this step" : "these steps"} failed:\n\n${list}\n\n${FAILED_STEPS_ADVICE} ` +
    "Say it in the recap when you call wrap_up again (or put the decision in `ask`): that call will close the turn. If the user's own " +
    `words rule a step out, don't do it: quote those words in the recap. ${noteIsNotTheirYes("either")}`
  );
}

/**
 * A close whose recap names a next step in the agent's own words, with no
 * question for the user: refused once per request. The words alone cannot
 * say whether the step is owed or offered to the user, so the refusal gives
 * advice for both (closing-text-advice.ts). A GPT chat testing an app on the owner's phone closed
 * twice in a row on "the next step is to pinpoint why the on-device request
 * failed", and the owner had to type "?" to get it going (Label Check Sol,
 * 2026-11-27). The open-steps refusal above only sees a step list, and this
 * request had none.
 */
const nextStepPushed = new Set<string>();
function namedNextStepRefusal(opId: string | undefined, recap: string): string | null {
  if (!opId || nextStepPushed.has(opId) || !narrationPromisesFollowup(recap)) return null;
  nextStepPushed.add(opId);
  if (nextStepPushed.size > 500) nextStepPushed.delete(nextStepPushed.values().next().value!);
  return `Not closed: your recap names a next step in your own words. ${closingTextAdvice("wrap_up")}\n${noteIsNotTheirYes("either")}`;
}

/**
 * A close whose recap says the request is not done ("I haven't built the
 * dashboard's lighting controls", "still has no verified way to command it")
 * and asks nothing: refused once per request, so the agent tries another route
 * or asks the one question that unblocks it (turn-loop/dead-end-close.ts).
 */
const deadEndPushed = new Set<string>();
function deadEndRefusal(opId: string | undefined, recap: string): string | null {
  if (!opId || deadEndPushed.has(opId)) return null;
  const sentence = deadEndClose(recap);
  if (!sentence) return null;
  deadEndPushed.add(opId);
  if (deadEndPushed.size > 500) deadEndPushed.delete(deadEndPushed.values().next().value!);
  return deadEndCloseRefusal(sentence);
}

/**
 * Each refusal tells the agent the next wrap_up closes the turn. The refusals
 * that read only the recap's words, and the one about failed steps, therefore
 * never follow another refusal in the same request: one of them on that next
 * call would make the promise false.
 * The open-steps refusal reads the plan, a fact, and refuses again only after
 * the plan moved (openSetAlreadyPushed).
 */
const refusedOps = new Set<string>();
function closeRefusal(sessionId: string, opId: string | undefined, recap: string): string | null {
  const firstRefusal = !opId || !refusedOps.has(opId);
  const refusal = openStepsRefusal(sessionId, opId)
    ?? (firstRefusal ? failedStepsRefusal(sessionId, opId) ?? namedNextStepRefusal(opId, recap) ?? deadEndRefusal(opId, recap) : null);
  if (refusal && opId) {
    refusedOps.add(opId);
    if (refusedOps.size > 500) refusedOps.delete(refusedOps.values().next().value!);
  }
  return refusal;
}

export const wrapUpTool: ToolDefinition = {
  name: "wrap_up",
  compactDescription: "End a turn that did work: `recap` is your closing answer; optionally one question with 1-2 answer buttons.",
  description:
    "End a turn in which you changed files, ran commands or did multi-step work. `recap` is your closing answer, shown as the " +
    "last paragraph of your reply: what you changed, how you checked it, and what is not done or not verified, in a few plain " +
    "sentences (markdown is fine). Write no other closing text: the recap is the answer. Only when the next move is the user's " +
    "(a choice, a go-ahead, an approval), add one short question in `ask` with one or two short answer buttons in `actions` " +
    "(1-3 words each, your recommendation first); a button sends its words as the user's reply. When you ask the user to " +
    "approve or read a document you wrote (a plan, a spec), pass its path in `open`: it opens beside the chat so they read all " +
    "of it, and the recap only says what it is and what you need from them. Call it once: the turn ends " +
    "when it succeeds. It checks off the step in progress, so send no update_plan before it. With steps of your plan not started or marked failed and no question, it is refused once: do them, or say in the " +
    "recap what stops you. Skip it for a short answer or plain conversation.",
  parameters: {
    type: "object",
    properties: {
      recap: { type: "string", description: "Your closing answer: what you changed, how you checked it, what is not done or not verified." },
      ask: { type: "string", description: `One short question, only when the user must decide or approve something. At most ${ASK_MAX_CHARS} characters; background goes in the recap.` },
      actions: { type: "array", items: { type: "string" }, description: `One or two short answers to \`ask\`, recommendation first, each at most ${ACTION_MAX_CHARS} characters.` },
      open: { type: "string", description: "A markdown file in the project (a plan, a spec) to open beside the chat for the user to read in full." },
    },
    required: ["recap"],
  },
  async execute(args): Promise<ToolResult> {
    const wrapUp = wrapUpOf(args);
    if (wrapUp === null) return { content: "wrap_up needs a recap.", isError: true };
    const tooLong = tooLongRefusal(wrapUp.recap) ?? questionRefusal(wrapUp);
    if (tooLong) return { content: tooLong, isError: true };
    const sessionId = (sessionIdOf(args) ?? "").trim();
    const doc = documentToOpen(args.open, sessionId);
    if (doc && "error" in doc) return { content: doc.error, isError: true };
    if (doc) wrapUp.open = doc.path;
    const op = operationIdOf(args) ? readOp(operationIdOf(args)!) : null;
    if (!doc && wrapUp.ask) {
      const putUp = documentPutUp(sessionId, op ? op.startedAt ?? op.createdAt : undefined);
      if (putUp) wrapUp.open = putUp;
    }
    const liveWork = sessionId ? liveBackgroundWork(sessionId) : [];
    if (sessionId && !wrapUp.ask && liveWork.length === 0) {
      const refusal = closeRefusal(sessionId, operationIdOf(args), wrapUp.recap);
      if (refusal) return { content: refusal, isError: true };
    }
    const plan = finishCurrentStep(sessionId, liveWork, op ? op.startedAt ?? op.createdAt : undefined);
    const said = wrapUp.ask ? " The question is shown with its buttons: end your turn here and wait for the answer." : "";
    const opened = wrapUp.open ? ` ${wrapUp.open} is opened beside the chat.` : "";
    return { content: `Shown to the user as the turn's recap.${opened}${said}`, metadata: { wrapUp, ...(plan.length > 0 ? { plan } : {}) } };
  },
};
