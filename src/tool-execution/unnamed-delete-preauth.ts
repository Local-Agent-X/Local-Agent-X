/**
 * The batch pre-pass for the un-named delete floor: ONE card per turn.
 *
 * Approvals are requested per tool call, and a model that wipes a folder emits
 * its deletes in one assistant turn — five calls, five cards. So before the
 * batch dispatches, every delete whose target the user did not name is
 * collected into a single confirmation, and each call later picks up its
 * answer in requireApprovalPhase. The rule itself lives in
 * unnamed-delete-gate.ts; this file only owns the asking.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import { decisionDenies, decisionRequiresPrompt, getApprovalManager, getRiskDecision } from "../approval-manager.js";
import { hasExternalIngestion } from "../data-lineage/external.js";
import { readOpMessages } from "../canonical-loop/index.js";
import { toolMessageStatus } from "./tool-message-carry.js";
import { resolveAgentPath, sessionWorkRootOf } from "../workspace/paths.js";
import { pathIsWithin } from "../security/layer/file-access.js";
import { readOp } from "../ops/op-store.js";
import { commandAnswer } from "../autonomy/agent-in-command.js";
import type { CallContext } from "./context.js";
import { plantedTextReason } from "./injection-exposure.js";
import { attendedRun } from "./deferred-call.js";
import { yesForCall } from "./owner-yes.js";
import {
  GATED_DELETE_TOOL,
  describeUnnamedDeletesForHuman,
  gateAppliesToModel,
  recordUnnamedDeleteDecision,
  unnamedDeletes,
} from "./unnamed-delete-gate.js";

/** When the operation began: its first message row is the user's request. */
function requestStartedAt(operationId: string | undefined): number | undefined {
  if (!operationId) return undefined;
  const first = readOpMessages(operationId)[0];
  const at = first ? Date.parse(first.createdAt) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

/**
 * A build worker deleting a folder inside the folder it builds in. A folder
 * delete with nobody watching is refused everywhere else; a build's worker
 * owns its build folder, the delete goes to the trash, and an autonomous build
 * runs what it can (Peter, 2026-11-28). A worker was refused twice removing
 * the cache folder it had made to test a cold start. A builder only: a
 * build's reviewer must not change what it reviews, so its delete is refused
 * (deferred-call.ts: a build's agent is never parked for the owner).
 */
function buildsOwnFolder(path: string, sessionId: string | undefined, operationId: string | undefined): boolean {
  let builder = false;
  try { builder = !!operationId && readOp(operationId)?.contextPack?.routing?.buildWorker === true; } catch { /* unreadable op: not known to be a builder */ }
  if (!builder) return false;
  const root = sessionWorkRootOf(sessionId);
  try { return !!root && pathIsWithin(root, resolveAgentPath(path, sessionId)); } catch { return false; /* a path the resolver refuses is not the build's */ }
}

/** The user already answered this exact call from their inbox. */
function answeredInInbox(id: string, opts: { toolCalls: ReadonlyArray<{ id: string; name: string; arguments: string }>; sessionId?: string }): boolean {
  const call = opts.toolCalls.find((tc) => tc.id === id);
  if (!call) return false;
  try { return getApprovalManager().callGrants.holds(opts.sessionId || "default", call.name, JSON.parse(call.arguments) as Record<string, unknown>); } catch { return false; /* arguments that need repair were never a parked call's */ }
}

/** A delete that runs without a card and is announced once it succeeded. */
export interface NoticedDelete { id: string; path: string }

export async function preauthorizeUnnamedDeletes(opts: {
  toolCalls: ReadonlyArray<{ id: string; name: string; arguments: string }>;
  /** The dispatch's tools: the card judges each call's arguments as repaired
   *  against its schema, the arguments it will actually run with. */
  toolMap: ReadonlyMap<string, ToolDefinition>;
  priorMessages: readonly ChatCompletionMessageParam[] | undefined;
  modelId: string | undefined;
  callContext: string;
  sessionId?: string;
  operationId?: string;
  onEvent?: (event: ServerEvent) => void;
}): Promise<NoticedDelete[]> {
  // A notice needs someone watching and somewhere to show it; without both,
  // those files ask (interactive) or follow the profile (unattended), as before.
  const canNotice = opts.callContext === "local" && !!opts.onEvent && gateAppliesToModel(opts.modelId);
  const classified = unnamedDeletes(opts.toolCalls, opts.priorMessages, {
    sessionId: opts.sessionId,
    untrustedSession: opts.sessionId ? hasExternalIngestion(opts.sessionId) : true,
    requestStartedAt: canNotice ? requestStartedAt(opts.operationId) : undefined,
    tools: opts.toolMap,
  });
  // A noticed delete records no decision: the autonomy profile still decides
  // it (Power runs it, Normal asks), exactly as for the agent's own files.
  const noticed = classified.filter((c) => c.notice).map(({ id, path }) => ({ id, path }));
  const gated = classified.filter((c) => !c.notice);
  if (gated.length === 0) return noticed;

  // The profile decides whether a delete is asked about (Peter, 2026-09-26:
  // "never see them in autonomous, just delete — power should stop as well").
  // A profile that denies destructive refuses each call in the approval phase.
  // One that allows it runs every delete_file — to the trash, announced with
  // Undo — and turns a shell delete of a file the user did not name back to
  // delete_file, the only delete that can be undone; no card either way. The
  // one exception is a shell delete of a file already IN the trash (`permanent`,
  // trashed-target.ts): delete_file is no route for it and the last copy goes,
  // so it is put to the user under every profile (Peter, 2026-10-02: when the
  // risk is "we're not sure", a card, not a hard block).
  const work = { sessionId: opts.sessionId, operationId: opts.operationId, callContext: opts.callContext as CallContext };
  const rule = getRiskDecision("destructive", opts.sessionId, work);
  if (decisionDenies(rule)) return noticed;
  // Agent in Command answers each of these as the user's yes would, whether
  // anyone is watching or not (autonomy/agent-in-command.ts).
  // Not once a personal agent has read planted orders: then only the owner's
  // yes will do, to a card that says so, or to the inbox item the call leaves
  // when no one is there to be asked.
  const planted = plantedTextReason(opts);
  const inCommand = commandAnswer("action", work) === "run";
  const commanded = !planted && inCommand;
  const watched = attendedRun(work);
  let asking = gated;
  const trashed: NoticedDelete[] = [];
  if (!decisionRequiresPrompt(rule)) {
    asking = [];
    for (const c of gated) {
      const shell = !opts.toolCalls.some((tc) => tc.id === c.id && tc.name === GATED_DELETE_TOOL);
      if (shell && c.permanent) asking.push(c);
      else if (shell) recordUnnamedDeleteDecision(c.id, { approved: false, reason: "use-delete-file" });
      else if (c.folderFiles !== undefined && !canNotice && !inCommand && !buildsOwnFolder(c.path, opts.sessionId, opts.operationId)) recordUnnamedDeleteDecision(c.id, { approved: false, reason: undefined });
      else trashed.push({ id: c.id, path: c.path });
    }
  }
  const announced = canNotice ? [...noticed, ...trashed] : noticed;
  if (asking.length === 0) return announced;
  if (commanded) {
    for (const c of asking) recordUnnamedDeleteDecision(c.id, { approved: true });
    return announced;
  }
  // A chat nobody is attached to, and the owner's work in command that read
  // planted orders: waiting here for a card would wait on nobody, so each call
  // asks for itself in the approval phase and its question goes to the inbox.
  // The yes given there comes back the same way, and needs no card either.
  const asksItself = (id: string): boolean => (opts.callContext === "local" && (answeredInInbox(id, opts) || (!watched && gateAppliesToModel(opts.modelId))))
    || (!!planted && inCommand && !watched);
  for (const c of asking) if (asksItself(c.id)) recordUnnamedDeleteDecision(c.id, { approved: "ask", why: describeUnnamedDeletesForHuman([c]) });
  asking = asking.filter((c) => !asksItself(c.id));
  if (asking.length === 0) return announced;
  // Interactive dispatch only, like the irreversible floor: an unattended run
  // is governed by its autonomy profile, which already blocks an unanswerable ask.
  if (opts.callContext !== "local" || !gateAppliesToModel(opts.modelId)) {
    // No one can answer a card here. File deletes keep whatever the autonomy
    // profile allows, as before; a FOLDER delete is refused — it only became
    // possible on 2026-09-25, with a card, and must not become possible with
    // no one watching — and so is a permanent delete, for the same reason.
    for (const c of asking) {
      const own = c.folderFiles !== undefined && !c.permanent && buildsOwnFolder(c.path, opts.sessionId, opts.operationId);
      if ((c.folderFiles !== undefined || c.permanent) && !own) recordUnnamedDeleteDecision(c.id, { approved: false, reason: undefined });
    }
    return announced;
  }

  // No event sink means no way to show a card, so an answer can never arrive.
  // Refuse rather than let a sink-less dispatch confirm its own delete.
  if (!opts.onEvent) {
    for (const c of asking) recordUnnamedDeleteDecision(c.id, { approved: false, reason: undefined });
    return announced;
  }

  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: GATED_DELETE_TOOL,
    toolCallId: asking[0].id,
    sessionId: opts.sessionId || "default",
    context: [describeUnnamedDeletesForHuman(asking), planted].filter(Boolean).join("\n"),
    action: `Delete ${asking.map((c) => c.path).join(", ")}${asking.some((c) => c.permanent) ? ", with no way back" : ""}.`,
    args: { paths: asking.map((c) => c.path) },
    // A remembered grant must not cover the next, different set of files.
    alwaysAsk: true,
    opId: opts.operationId,
    asks: [{ kind: "irreversible" }, ...(planted ? [{ kind: "planted-text" } as const] : [])], callContext: work.callContext,
    emit: opts.onEvent,
  });
  for (const c of asking) {
    recordUnnamedDeleteDecision(c.id, outcome.approved ? { approved: true, ...(outcome.yes ? { yes: yesForCall(outcome.yes, c.id) } : {}) } : { approved: false, reason: outcome.reason === "refused-in-command" ? undefined : outcome.reason });
  }
  return announced;
}

/** After the batch: one notice, with Undo, for every noticed delete that went
 *  through. A delete that failed or was blocked announces nothing. The paths
 *  are absolute, the spelling the Undo route and restore_file resolve. */
export function announceNoticedDeletes(
  noticed: readonly NoticedDelete[],
  results: readonly ChatCompletionMessageParam[],
  onEvent: ((event: ServerEvent) => void) | undefined,
  sessionId: string | undefined,
): void {
  if (!onEvent || noticed.length === 0) return;
  const deleted = noticed.filter((n) => {
    const row = results.find((r) => r.role === "tool" && r.tool_call_id === n.id);
    return !!row && toolMessageStatus(row) === "ok";
  });
  if (deleted.length === 0) return;
  onEvent({
    type: "delete_notice",
    files: deleted.map((n) => resolveAgentPath(n.path, sessionId)),
    toolCallIds: deleted.map((n) => n.id),
  });
}
