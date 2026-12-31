// Sandboxed-execute phase: inject _onProgress, run tool.execute() with the
// transient-error retry policy, apply the delivery-point taint policy
// (sensitive-read-taint.ts — taint commits only for bytes that actually reach
// the model; fully-stubbed results never taint), then record stats /
// circuit-breaker state / rate-limit consumption.

import type { ServerEvent, ToolResult } from "../types.js";
import { circuitArgsSig, recordCircuitFailure, recordCircuitSuccess } from "../circuit-breaker.js";
import { withoutEvidenceJson } from "../memory/evidence-args.js";
import { recordToolCall as recordToolStat } from "../tool-tracker.js";
import { recordToolRateLimitUse } from "./rate-limiter.js";
import { setPreExecuteTaintFloor, applyResultTaintPolicy, maskDeliveredSecrets } from "./sensitive-read-taint.js";
import { settleProvisionalTaint } from "../data-lineage/index.js";
import type { Phase, ToolCallContext } from "./context.js";
import { commandAnswer, commandGrantId } from "../autonomy/agent-in-command.js";
import { CONTINUE } from "./context.js";
import { RetryableToolResultError } from "../resilience-policy.js";
import { ToolTimeoutError } from "./tool-timeout.js";
import { timeout, blocked, ok } from "../tools/result-helpers.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { pathSpecsForCall, shellCommandOf, waitsForShellCommand } from "../tool-registry.js";
import { isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { checkFreshness, recordFileSeen, unchangedSinceSeen, seenViewFromReadResult } from "../tools/read-state.js";
import { shownAndUnchanged } from "../tools/shell-sightings.js";
import { READ_DEDUP_STUB_LEAD, readContentInView } from "./read-dedup-evidence.js";
import { getModelView } from "./model-view.js";
import { attendedHostFallbackNotice, unattendedShellBlock } from "./unattended-shell-gate.js";
import { createLogger } from "../logger.js";
import { fromInbox, parkNeedsUser, parkOrRefuse, takeOwnerYes } from "./deferred-call.js";
import { yesCovers } from "./owner-yes.js";
import { mayBeCovered, restrictionStops } from "./restricted-call-gate.js";
import { quotedName } from "./card-words.js";
import { whyAsked } from "./ask-texts.js";
import { createToolRunner } from "./tool-runner.js";
import { beginStep, notBegun, runInStep } from "./cut-short.js";
import { enrollCreatedFiles, statCreateTargets } from "./created-files.js";
import { recordWrittenClaims } from "./claim-clash-gate.js";
import { checkShellDeleteHappened } from "./verify-shell-deletes.js";
import { editPinsContent } from "./edit-pins-content.js";

const logger = createLogger("tool-execution");

/** An attended shell on a host the cage fell back from runs, and says so in
 *  the chat the first time this session, never silently. */
function noticeHostFallback(ctx: Parameters<Phase>[0]): void {
  const notice = attendedHostFallbackNotice(ctx.sessionId ?? "", ctx.tc.name, ctx.callContext);
  if (!notice) return;
  logger.warn(`[sandbox] ${notice}`);
  ctx.onEvent?.({ type: "tool_progress", toolName: ctx.tc.name, toolCallId: ctx.tc.id, message: notice } as ServerEvent);
}


// The task-artifact pre-stat and enrollment live in created-files.ts, over
// create-target-path.ts's mapping — shared with the audit phase's provenance
// recording, one mapping for both.

/** A result other than a `read` of the file showed this session the file whole
 *  (shell-sightings.ts, the one definition), and the file is still that text;
 *  if so the session has seen it, and that is recorded like a read. */
function shownByAnotherResult(sessionId: string | undefined, path: string): boolean {
  if (!shownAndUnchanged(sessionId, path)) return false;
  try { recordFileSeen(sessionId, path); } catch { /* freshness is best-effort */ }
  return true;
}

/** The row for a call that threw instead of returning a result. The journal is
 *  always told (a non-idempotent call that was cut off is ambiguous and must
 *  not be replayed). But a TIMEOUT is shown to the model as a timeout:
 *  "outcome is ambiguous, reconcile the external system" said nothing about
 *  the fact that the command simply ran out of time, or that process_start
 *  exists for work this long. */
function failureRow(e: unknown, reconciliation: ToolResult | null, progressLog: string[]): ToolResult {
  if (e instanceof ToolTimeoutError) {
    // A hung tool: hand the model a hard [timeout] row so it can't narrate
    // "done" against silence. The execute promise is orphaned (no abort), so
    // tell the model to VERIFY state rather than assume success or failure.
    // Whatever the tool streamed via _onProgress before the deadline is the
    // one work product we still hold — surface it as partial_output (tail-
    // capped) instead of discarding it with the orphaned promise.
    const partial = progressLog.length > 0 ? progressLog.join("\n").slice(-4_000) : undefined;
    return timeout(
      `Tool "${e.toolName}" exceeded its ${e.ms}ms timeout and was abandoned. It may still be running in the background.`,
      {
        duration_ms: e.ms,
        ...(partial ? { partial_output: partial } : {}),
        recovery:
          `Do NOT assume this succeeded or failed. Verify actual state before continuing: ` +
          `check process_status / process_list for a still-running process, and inspect the ` +
          `filesystem for any partial output. If the work is long-running, re-run it via an async tool (e.g. process_start / op_submit_async) and poll.`,
      },
    );
  }
  return reconciliation ?? { content: `Tool error: ${(e as Error).message}`, isError: true };
}

/**
 * The user's yes to this exact call, given from the inbox: a gate inside the
 * tool that would ask a person (a sensitive page, a credential fill) reads it
 * off the call and proceeds, for what the user was shown (internal-args.ts
 * userGrantOf). A grant exists only for the one call the user approved, so
 * taking it here consumes nothing another call could use.
 * Beside it, Agent in Command's yes for the owner's work
 * (autonomy/agent-in-command.ts): only the gates whose card is an action read
 * it, never a stored secret's or an order's.
 */
function stampGrants(ctx: ToolCallContext): void {
  const given = takeOwnerYes(ctx);
  if (given) ctx.args._userGrant = given;
  if (commandAnswer("action", ctx) === "run") ctx.args._commandGrant = commandGrantId();
  if (ctx.checkedFiles) ctx.args._checkedFiles = ctx.checkedFiles;
}

/** The tool did not run: it asked for something, or was told to try later. */
const neverRan = ({ metadata }: ToolResult): boolean => !!(metadata?.deferredTo || metadata?.stillAsks || metadata?.tryLater);

/** What a call from the inbox asks before it changes a file nobody read since:
 *  no run is left to read it first. */
const UNREAD_FILE = [{ kind: "override" as const }];

const UNWATCHED_SHELL = [{ kind: "unattended-shell" as const }];

/** A shell command nobody is watching. A cage still proving its fence answers
 *  in seconds; that one is a retry, not something to put in front of the user.
 *  Any other refusal is parked for the user's yes, and that yes runs it; so
 *  does Agent in Command's. */
function heldWithNobodyWatching(ctx: ToolCallContext): boolean {
  const { tc } = ctx;
  const shellBlock = unattendedShellBlock(tc.name, ctx.callContext);
  if (!shellBlock) return false;
  if (!shellBlock.metadata?.proofPending && (yesCovers(takeOwnerYes(ctx), UNWATCHED_SHELL, tc.id) || commandAnswer("action", ctx) === "run")) return false;
  ctx.result = shellBlock.metadata?.proofPending ? shellBlock : parkOrRefuse(ctx, shellBlock.content, shellBlock, UNWATCHED_SHELL, { forOwner: whyAsked(UNWATCHED_SHELL[0], "LAX") });
  return true;
}

/** A leak caught, or a page changed, while a card was open. */
async function heldByRestriction(ctx: ToolCallContext): Promise<boolean> {
  const stopped = await restrictionStops(ctx);
  if (!stopped) return false;
  ctx.result = stopped;
  ctx.allowed = false;
  return true;
}

/** The call's stats, its rate-limit use and the circuit breaker's count. */
function recordHowItWent(ctx: ToolCallContext, result: ToolResult, durationMs: number): void {
  const { tc, sessionId } = ctx;
  const succeeded = !result.isError;
  try { recordToolStat(tc.name, sessionId || "default", succeeded, durationMs, result.isError ? result.content?.slice(0, 200) : undefined); } catch { /* tracker should never break the call */ }
  try { recordToolRateLimitUse(tc.name, sessionId); } catch { /* same */ }
  const circuitSig = circuitArgsSig(withoutEvidenceJson(tc.name, tc.arguments));
  if (succeeded) {
    recordCircuitSuccess(sessionId, tc.name, circuitSig);
  } else if (!(fromInbox(ctx) && neverRan(result))) {
    recordCircuitFailure(sessionId, tc.name, typeof result.content === "string" ? result.content : undefined, circuitSig);
  }
}

export const runSandboxedPhase: Phase = async (ctx) => {
  const { tc, tool, args, sessionId, signal, onEvent } = ctx;
  // The path spec, if any, whose file the session knows after this call
  // (tool-policies.types.ts knowsContent); changing that file is guarded.
  const contentKnown = pathSpecsForCall(tc.name, args).find((spec) => spec.knowsContent);
  const freshnessGuarded = contentKnown && contentKnown.action !== "read" ? contentKnown : undefined;
  if (!tool) return CONTINUE;

  if (heldWithNobodyWatching(ctx) || (mayBeCovered(ctx) && await heldByRestriction(ctx))) return CONTINUE;
  noticeHostFallback(ctx);
  stampGrants(ctx);

  // Progress messages double as the timeout path's partial-output capture:
  // withTimeout orphans the execute promise on expiry, so whatever the tool
  // streamed via _onProgress is the only work product we can still surface
  // (metadata.partial_output on the [timeout] row). Bounded so a chatty
  // long-runner can't grow the buffer without limit.
  const progressLog: string[] = [];
  const onProgress = (message: string) => {
    progressLog.push(message);
    if (progressLog.length > 200) progressLog.shift();
    onEvent?.({ type: "tool_progress", toolName: tc.name, toolCallId: tc.id, message } as ServerEvent);
  };

  // Stale-read guard: refuse to change a file this session hasn't seen the
  // current bytes of — an in-place edit always, a whole-file write when there
  // is a file to replace (a new file has nothing to be stale against). Runs
  // before execute (and before circuit-breaker accounting) so a "re-read
  // first" never trips the breaker — it's guidance, not a tool failure.
  const guardedPath = args[freshnessGuarded?.arg ?? ""];
  if (freshnessGuarded && typeof guardedPath === "string" && guardedPath) {
    // Path resolution / freshness is best-effort: a malformed path is the
    // tool's job to report, not ours to crash on, so swallow and fall through.
    let resolved: string | null = null;
    try { resolved = resolveAgentPath(guardedPath, sessionId); } catch { /* let the tool handle it */ }
    const inPlace = freshnessGuarded.action === "edit";
    const guarded = resolved !== null && (inPlace || existsSync(resolved));
    const fresh = resolved && guarded ? checkFreshness(sessionId, resolved) : "ok";
    // An unseen file whose edit quotes unique current text is known well
    // enough (edit-pins-content.ts); a changed one still needs a re-read. A
    // file another result showed the model whole, under the file's own path,
    // has been seen (shell-sightings.ts), and is recorded so.
    const shownByShell = resolved !== null && fresh !== "ok" && shownByAnotherResult(sessionId, resolved);
    const saidAnyway = fromInbox(ctx) && yesCovers(takeOwnerYes(ctx), UNREAD_FILE, tc.id);
    if (resolved && fresh !== "ok" && !shownByShell && !saidAnyway && !(fresh === "unseen" && inPlace && editPinsContent(args, resolved))) {
      const verb = inPlace ? "edit" : "overwrite";
      ctx.result = blocked(
        fresh === "unseen"
          ? `Refusing to ${verb} ${resolved}: this session hasn't read it. Read the file first so you ${inPlace ? "edit its current contents" : "know what you are replacing"}.`
          : `Refusing to ${verb} ${resolved}: it changed on disk since this session last read it. Re-read it — ${inPlace ? "your old_string or line numbers may be stale" : "the file is not what you saw"}.`,
        { recovery: `Call read with path="${args.path}", then retry this ${inPlace ? "edit" : "write"}.`, layer: "stale-read-guard" },
      );
      if (fromInbox(ctx)) {
        ctx.result = parkOrRefuse(ctx, ctx.result.content, ctx.result, UNREAD_FILE, {
          forOwner: `${fresh === "unseen" ? `LAX has no record of the agent reading ${quotedName(guardedPath)} before it asked` : `${quotedName(guardedPath)} has changed since the agent last read it`}, so this ${inPlace ? "change may not fit it" : "replaces text the agent has not seen"}.`,
        });
      }
      return CONTINUE;
    }
  }

  // Read-dedup: a full re-read of a file whose CURRENT disk bytes this session
  // provably already holds (hash-verified — mtime is only a prefilter) returns
  // a one-line stub instead of re-shipping the content. Partial/screened views
  // never dedup, an explicit offset/limit is the model's force-re-read lever,
  // and relative paths are exempt (their resolution can be work-root-dependent,
  // so only the session-independent absolute form is safe to stub). An
  // include_imports read is NEVER served the stub: the seen-record and its
  // hash cover only the MAIN file, so a stub would silently drop the requested
  // import expansion (and depth-1 files can change while the main hash holds).
  // The session having read the file is not enough: the model's input must
  // still carry that read (read-dedup-evidence.ts).
  // Runs before execute and before accounting, like the freshness guard: a
  // served stub is guidance, not a tool run.
  if (tc.name === "read" && typeof args.path === "string" && args.path &&
      args.offset === undefined && args.limit === undefined && !args.include_imports &&
      isAbsolute(args.path)) {
    let resolved: string | null = null;
    try { resolved = resolveAgentPath(args.path, sessionId); } catch { /* let the tool handle it */ }
    if (resolved && unchangedSinceSeen(sessionId, resolved) && readContentInView(getModelView(ctx.operationId) ?? ctx.priorMessages, resolved, sessionId)) {
      ctx.result = ok(
        `${READ_DEDUP_STUB_LEAD}: ${resolved} (content-hash verified). ` +
        `Your existing view of this file is still current, so the re-read was skipped. ` +
        `To force a full re-read anyway, pass an explicit offset (e.g. offset=1).`,
        { path: resolved, unchanged: true },
      );
      return CONTINUE;
    }
  }

  // Its step ended while its gates were asking: not begun.
  const unbegun = notBegun(ctx);
  if (unbegun) {
    ctx.result = unbegun;
    return CONTINUE;
  }

  // Task-artifact pre-stat (created-files.ts): which targets are absent now.
  const pendingCreates = statCreateTargets(tc.name, args, sessionId);

  const startedAt = Date.now();
  ctx.startedAt = startedAt;
  const runner = createToolRunner({ tool, args, operationId: ctx.operationId, toolCallId: tc.id, toolName: tc.name, sessionId, signal, onProgress });
  // A journal-suppressed call (crash-recovery re-dispatch replaying a
  // completed entry, or its blocked siblings) never executes in THIS
  // invocation — flag it so execution-effect recorders in the trailing audit
  // (provenance) don't attribute a write that did not happen now.
  if (runner.replayed) ctx.resultReused = "journal-replay";

  // Provisional arg-derived taint floor (R4-09): up before execute so a
  // co-batched egress check can't observe an empty floor. The post-execute
  // policy upgrades it with content fingerprints (bytes delivered) or retracts
  // it (result fully stubbed — delivery-point invariant).
  const floor = setPreExecuteTaintFloor(tc.name, args, sessionId);

  try {
    const ran = await runInStep(ctx.step ?? beginStep(undefined, undefined), { name: tc.name, args, signal }, (own) => runner.run(own));
    ctx.result = ran.result;
    if (ran.cut) {
      // Ended by the user, not by a fault of the tool: no failure to count, and
      // the journal keeps this result, so a restart does not run the call again.
      runner.complete(ran.result);
      return CONTINUE;
    }
    // Delivery-point taint + redaction policy (sensitive-read-taint.ts): scans
    // the result, swaps in the redaction stub when sensitive bytes would reach
    // the model, and commits taint ONLY for bytes actually delivered.
    ctx.result = applyResultTaintPolicy(tc.name, args, sessionId, ctx.result, floor);
    // A refusal the tool made for want of a person is parked for the user's
    // yes in an unattended run, as a pipeline gate's would be (deferred-call.ts).
    if (ctx.result) ctx.result = parkNeedsUser(ctx, ctx.result);
    // An exit code says the shell ran, not that the delete happened: a delete
    // whose targets are still there is reported as not done (verify-shell-deletes.ts).
    // Only once the command has exited: a background command is still running.
    const ranCommand = shellCommandOf(tc.name, args);
    if (ctx.result && ranCommand !== undefined && waitsForShellCommand(tc.name)) {
      ctx.result = checkShellDeleteHappened(ranCommand, ctx.result, sessionId);
    }
  } catch (e) {
    const reconciliation = runner.reconcile(e);
    if (e instanceof RetryableToolResultError && !reconciliation) {
      // The tool's own result, delivered after the runner stopped retrying:
      // the same taint + masking seam as a result returned on the first try.
      ctx.result = applyResultTaintPolicy(tc.name, args, sessionId, e.result, floor);
    } else {
      // Rows built here still carry tool bytes (streamed stdout/stderr, an
      // error message), so they pass the delivery-point mask too: a hanging
      // command that printed a registered secret must not show it.
      ctx.result = maskDeliveredSecrets(tc.name, args, failureRow(e, reconciliation, progressLog), floor);
    }
  } finally {
    // However it ended, what still stands of the floor may be in the model's hands.
    settleProvisionalTaint(sessionId || "default", floor.id);
  }

  const result = ctx.result!;
  runner.complete(result);
  const durationMs = Date.now() - startedAt;
  const succeeded = !result.isError;
  const seenPath = args[contentKnown?.arg ?? ""];
  if (succeeded && contentKnown && typeof seenPath === "string" && seenPath) {
    // Reads record HOW the file was seen (partial/range views never dedup);
    // writes/edits pass no view — the session knows the whole resulting file,
    // and re-recording refreshes the diff snapshot to the post-edit bytes.
    const view = contentKnown.action === "read" ? seenViewFromReadResult(args, result.metadata) : undefined;
    try { recordFileSeen(sessionId, resolveAgentPath(seenPath, sessionId), view); } catch { /* freshness is best-effort */ }
  }
  enrollCreatedFiles(sessionId, pendingCreates, result);
  await recordWrittenClaims(ctx, result);
  recordHowItWent(ctx, result, durationMs);
  return CONTINUE;
};
