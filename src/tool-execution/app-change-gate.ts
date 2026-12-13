// A call that changes Local Agent X itself in this process (its settings, its
// own source, its version, its look, the servers, services, skills, agents and
// accounts it has), that schedules work to run later on its own, or that
// starts or resumes an app build in the background, is made only when the
// owner asks for it: a turn someone else started is refused (who-asked.ts
// "someone-else": another person on a bridge, another Agent X or an app on
// this computer over mcp-serve, the agent's own request to its chat route),
// and so is a background task or job that such a turn started, at any depth
// (ops/op-starter.ts; every spawn door carries it, ops/spawn-doors.test.ts).
//
// The in-process twin of own-server-change-gate.ts, which decides the same
// for a request to the app's own server. It runs before the pre-dispatch
// gates, so no card is raised: a card would put the change to the owner as if
// they had asked, and a narrowing change (a kill switch turned off) raises
// none and would simply run.
//
// A background call whose lineage could not be read to its end may be
// someone else's, so it is never taken for the owner's work: the owner is
// asked on a card, as own-server-change-gate.ts asks.
//
// Scheduled work and a build are refused for the same reason a change to the
// app is: what they leave behind runs on after the turn, as the owner's job,
// past the caller's limits and after the caller is revoked.
//
// Which calls change the app, schedule work or start a build is the policy
// row's `changesApp` / `schedulesWork` / `startsBuild`
// (tool-policies.types.ts), never a list here.

import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { CONTINUE } from "./context.js";
import { policyRowOf } from "../tool-registry.js";
import { addApprovalReason } from "./approval-card-text.js";
import { appChangeAskReason, refuseChangeBySomeoneElse, type OwnerOnlyWords } from "./own-server-change-gate.js";
import { whoAsked } from "./who-asked.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tool-execution.app-change");

/** What this call would change about the app itself ("its settings"), or
 *  null when it changes nothing of it. */
export function appChangeOf(toolName: string, args: Record<string, unknown>): string | null {
  const spec = policyRowOf(toolName)?.changesApp;
  if (!spec) return null;
  if (spec.forActions && !spec.forActions.includes(String(args.action ?? ""))) return null;
  return spec.what;
}

/** What work this call would schedule ("a new scheduled mission"), or null.
 *  A row whose scheduling hangs on an argument schedules only when the call
 *  passes it as true. */
export function scheduledWorkOf(toolName: string, args: Record<string, unknown> = {}): string | null {
  const spec = policyRowOf(toolName)?.schedulesWork;
  if (!spec) return null;
  if (spec.whenArg !== undefined && args[spec.whenArg] !== true) return null;
  return spec.what;
}

/** What build this call would start or resume ("a new app build in the background"), or null. */
export function buildStartOf(toolName: string): string | null {
  return policyRowOf(toolName)?.startsBuild?.what ?? null;
}

const SCHEDULING_WORDS: OwnerOnlyWords = {
  rule: "Only the owner schedules work on this machine",
  tell: "Tell them that only the owner schedules work on this machine, and continue with the rest of their request.",
};

const BUILD_WORDS: OwnerOnlyWords = {
  rule: "Only the owner starts or resumes an app build on this machine",
  tell: "Tell them that only the owner starts or resumes an app build on this machine, and continue with the rest of their request.",
};

/** What only the owner may ask this call for, with the refusal's words
 *  (none: a change to the app itself); null when anyone's turn may make it. */
function ownerOnlyUseOf(toolName: string, args: Record<string, unknown>): { what: string; words?: OwnerOnlyWords } | null {
  const change = appChangeOf(toolName, args);
  if (change) return { what: change };
  const scheduled = scheduledWorkOf(toolName, args);
  if (scheduled) return { what: scheduled, words: SCHEDULING_WORDS };
  const build = buildStartOf(toolName);
  return build ? { what: build, words: BUILD_WORDS } : null;
}

export function appChangeGate(ctx: ToolCallContext): PhaseOutcome {
  const use = ownerOnlyUseOf(ctx.tc.name, ctx.args);
  if (!use) return CONTINUE;
  const who = whoAsked(ctx);
  const what = `${ctx.tc.name}: ${use.what}`;
  if (who.kind === "unrecorded" && ctx.callContext !== "local") {
    logger.info(`[who-asked] ${what}: lineage unreadable, the owner is asked (session ${ctx.sessionId ?? "none"}, op ${ctx.operationId ?? "none"})`);
    addApprovalReason(ctx, appChangeAskReason(who, what)!);
    return CONTINUE;
  }
  if (who.kind !== "someone-else") return CONTINUE;
  logger.info(`[who-asked] ${what} refused: started by someone else (session ${ctx.sessionId ?? "none"}, op ${ctx.operationId ?? "none"})`);
  return refuseChangeBySomeoneElse(ctx, who.by, what, use.words);
}
