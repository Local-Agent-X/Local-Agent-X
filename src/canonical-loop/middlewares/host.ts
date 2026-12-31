/**
 * Phase dispatcher for the canonical-loop middleware stack.
 *
 * Builds a CanonicalLoopContext and walks the registered middlewares for
 * one phase, in stack order. Short-circuits on the first non-"continue"
 * result, so a nudge / abort from an earlier middleware preempts later ones
 * for THIS phase only — the next phase walks the whole stack again from the
 * top.
 *
 * Returns the firing middleware's name in `firedBy` so the caller can
 * surface a friendly stop reason in chat.
 */
import type { Op } from "../../ops/types.js";
import type { ToolCall, ToolDescriptor } from "../contract-types.js";
import type { ServerEvent } from "../../types.js";
import type {
  CanonicalLoopContext,
  CanonicalMiddleware,
  CanonicalMiddlewareResult,
  CanonicalToolResultView,
} from "./types.js";
import { getDefaultMiddlewareStack } from "./registry.js";
import { readOpMessages, readOpTurns } from "../store.js";
import { isCommittingTool, rowCommittedSubstantiveWork } from "../../committing-tool-check.js";
import { resolveOpModel } from "../op-model.js";
import { toolsTagged } from "../../tool-registry.js";
import { userAuthoredRequest } from "../../slash-commands.js";

export type PhaseName = "beforeTurn" | "afterModelCall" | "afterToolExecution";

/** Result of running one phase against the middleware stack. Carries the
 *  short-circuited verdict plus the name of the middleware that produced it.
 *  Discriminated union so consumers can switch on `kind` exhaustively. */
export type FiredMiddlewareResult = CanonicalMiddlewareResult & { firedBy?: string };

export interface BuildContextArgs {
  op: Op;
  turnIdx: number;
  /** Tool descriptors advertised to the adapter. */
  tools?: ToolDescriptor[];
  /** Tool calls this turn requested. May start empty in beforeTurn. */
  toolCalls?: ToolCall[];
  /** Tool results this turn produced. May start empty before afterToolExecution. */
  toolResults?: CanonicalToolResultView[];
  /** Assistant text emitted this turn. May start empty in beforeTurn. */
  assistantContent?: string;
  /** Optional event forwarder (chat path); undefined for headless ops. */
  onEvent?: (event: ServerEvent) => void;
  /** Per-op evidence history maintained by the caller across turns. */
  evidenceHistory: number[];
}

/**
 * Construct a CanonicalLoopContext for one phase invocation. Cheap to
 * rebuild — derived state (toolsCalledThisOp, the three committing tallies,
 * attemptedToolsThisOp) is read from op_turns/op_messages each call.
 */
export function buildCanonicalLoopContext(args: BuildContextArgs): CanonicalLoopContext {
  const { op } = args;
  const opAny = op as unknown as {
    contextPack?: { preferredProvider?: string; budget?: unknown };
    model?: string;
  };
  const contextPack = (op as { contextPack?: { preferredProvider?: string } }).contextPack;
  const provider = contextPack?.preferredProvider
    ?? (opAny as { provider?: string }).provider
    ?? "unknown";
  // Resolve the op's model (see op-model.ts for the authority order). If
  // nothing resolves, throw — that's a real upstream plumbing bug and silently
  // substituting a hardcoded default would mask it.
  const model = resolveOpModel(op);
  if (!model) {
    throw new Error(
      `[canonical-loop] No model resolvable for op ${op.id}. ` +
      `Neither op.model nor op.canonical.model is set, and ~/.lax/settings.json has no .model field. ` +
      `This is an upstream plumbing bug — fix the op-creation site or settings.json. ` +
      `Refusing to silently default; that masks the real failure.`
    );
  }

  // Per-op success ledger. A tool name lands here only when a prior turn's
  // toolCallSummary recorded resultStatus === "ok" for it. Attempts that
  // errored or were cancelled DO NOT count as proof of work — otherwise a
  // failed agent_spawn (or any other spawn-class tool) lets the model claim
  // "background worker is on it" and clear the hallucination guard. The
  // structured per-turn summary in op_turns is the authoritative source;
  // op_messages doesn't carry status alongside the tool name.
  //
  // The same walk also builds the ARG-AWARE projection (types.ts): substantive
  // (rowCommittedSubstantiveWork — task ledger excluded). Two Sets in a loop
  // that already runs. They answer DIFFERENT questions — do not collapse them,
  // and do not add a third "abort-safety" projection back: one shipped, its
  // only reader was mid-turn-stale, and it was reverted there because the
  // arg-aware `browser` verdict is a regex over button text (see
  // mid-turn-stale.ts). An unread Set with a safety-sounding name is the trap
  // that produced that wiring in the first place.
  //
  // Why a middleware holding a ctx must read these instead of calling
  // readOpTurns itself: THIS function runs three times per turn —
  // turn-loop/middleware-phases.ts rebuilds the context at beforeTurn,
  // afterModelCall and afterToolExecution — so its walk is already 3 per turn, and every
  // reader that walks the op again is multiplied by the same 3. Exactly one
  // per-turn re-walk was actually removed when these sets landed: open-steps'
  // afterModelCall (opCommittedSubstantiveWork(readOpTurns(...))), and only on
  // turns that get that far, since the hook returns early when the session has
  // no open tasks. open-steps' other two readOpTurns calls (opTouchedTaskLedger
  // and earnedDoneNudge) run on the decide-outcome path, have no ctx to read
  // from, and stay. Nothing else was ever paying for a second walk — the rule
  // is here to stop the NEXT reader from adding one, not to claim a fix.
  const toolsCalledThisOp = new Set<string>();
  const committingToolsThisOp = new Set<string>();
  const substantiveCommittingToolsThisOp = new Set<string>();
  let substantiveCommitCountThisOp = 0;
  let ownCommitsSinceHandOff: number | null = null;
  const handsWorkOff = new Set(toolsTagged("delegation"));
  const attemptedToolsThisOp = new Set<string>();
  for (const turn of readOpTurns(op.id)) {
    for (const s of turn.toolCallSummary ?? []) {
      attemptedToolsThisOp.add(s.tool);
      if (s.resultStatus !== "ok") continue;
      toolsCalledThisOp.add(s.tool);
      if (isCommittingTool(s.tool)) committingToolsThisOp.add(s.tool);
      // A hand-off starts the count whatever its own verdict as a commit.
      if (handsWorkOff.has(s.tool)) ownCommitsSinceHandOff = 0;
      // The row reader re-checks resultStatus itself — that gate is
      // deliberately inside the shared reader so no caller can read a
      // `committing: true` stamped on a call policy blocked before it ran.
      if (rowCommittedSubstantiveWork(s)) {
        substantiveCommittingToolsThisOp.add(s.tool);
        substantiveCommitCountThisOp++;
        if (ownCommitsSinceHandOff !== null && !handsWorkOff.has(s.tool)) ownCommitsSinceHandOff++;
      }
    }
  }

  // ── Two DIFFERENT user-message fields. Read the one whose question you ask.
  //
  // `userMessage` = FIRST user row, op.task as fallback. Historically named
  // "the message that kicked off this op", which it is NOT once the session has
  // history: chat-runner/seed-messages.ts seeds the entire prior conversation
  // as user rows and appends the current message LAST, so this lands on the
  // session's OLDEST user line. Still populated for any external reader, but
  // NO middleware may read it: all ten former readers moved to
  // `currentUserMessage` (e9826231), and current-user-message.contract.test.ts
  // fails naming the file if one reads `.userMessage` again.
  let userMessage = "";
  for (const r of readOpMessages(op.id)) {
    if (r.role !== "user") continue;
    const t = (r.content as { text?: string })?.text;
    if (typeof t === "string" && t) { userMessage = t; break; }
  }
  if (!userMessage) userMessage = op.task ?? "";

  // `currentUserMessage` = what the user AUTHORED to open THIS op. One op is
  // created per user message and both interactive creation sites stamp the
  // message into op.task (chat-runner/create-op.ts:70, agent-runner/run.ts:83),
  // so op.task is exact and, unlike the last user row, cannot drift onto a
  // harness nudge or a mid-turn inject — both of which are appended with
  // role:"user" (turn-loop/nudges.ts, turn-loop/inject-drain.ts).
  //
  // On the chat path op.task is stamped AFTER slash expansion, so for
  // `/senior-engineer fix X` it holds the **SLASH COMMAND** wrapper plus the
  // whole SKILL.md body. That body is instruction TO the model, not a request
  // FROM the user: judged raw, every template trips the sweep/cleanup/look
  // regexes on its own words ("every", "delete", "design"), the instruction
  // ledger reads its "hands-off" prose as a user prohibition, and the LLM
  // judges' 280/400-char task slices never reach the actual ask. The
  // methodology still reaches the model through the seeded messages; the gates
  // only need the ask, so recover it. Non-expansions pass through byte-identical.
  const currentUserMessage = userAuthoredRequest(op.task ?? "");

  const tools = args.tools ?? [];
  const toolNames = new Set(tools.map(t => t.name));

  return {
    op,
    turnIdx: args.turnIdx,
    userMessage,
    currentUserMessage,
    provider,
    model,
    tools,
    toolNames,
    assistantContent: args.assistantContent ?? "",
    toolCalls: args.toolCalls ?? [],
    toolResults: args.toolResults ?? [],
    toolsCalledThisOp,
    committingToolsThisOp,
    substantiveCommittingToolsThisOp,
    substantiveCommitCountThisOp,
    ownCommitsSinceHandOff,
    attemptedToolsThisOp,
    evidenceHistory: args.evidenceHistory,
    onEvent: args.onEvent,
  };
}

export async function runMiddlewarePhase(
  ctx: CanonicalLoopContext,
  phase: PhaseName,
  middlewares: CanonicalMiddleware[] = getDefaultMiddlewareStack(),
): Promise<FiredMiddlewareResult> {
  for (const mw of middlewares) {
    if (mw.when && !mw.when(ctx)) continue;
    const hook = mw[phase];
    if (!hook) continue;
    const res = await hook(ctx);
    if (res.kind !== "continue") return { ...res, firedBy: mw.name };
  }
  return { kind: "continue" };
}

/**
 * Active middleware stack — opt-in.
 *
 * Default: empty `[]`. The canonical-loop turn driver runs zero middlewares
 * unless a caller has explicitly installed a stack. This keeps P4.C2
 * "additive only": shipping the implementation without changing the
 * observable behavior of canonical-loop until a caller (production chat-
 * runner, P4.C3-C5 migrators) flips it on.
 *
 * Callers that want the full legacy safety parity call
 * `enableDefaultMiddlewareStack()` once at boot. Tests that need a
 * specific stack pass it to `setMiddlewareStack`.
 */
let activeStack: CanonicalMiddleware[] = [];

export function setMiddlewareStack(stack: CanonicalMiddleware[]): void {
  activeStack = stack;
}

/** Install the default canonical safety stack (mirrors agent-loop's
 *  per-provider universal middlewares + provider-specific extras). */
export function enableDefaultMiddlewareStack(): void {
  activeStack = getDefaultMiddlewareStack();
}

export function getActiveMiddlewareStack(): CanonicalMiddleware[] {
  return activeStack;
}

/** Test/runtime hook — drop any installed stack. */
export function _resetMiddlewareStack(): void {
  activeStack = [];
}
