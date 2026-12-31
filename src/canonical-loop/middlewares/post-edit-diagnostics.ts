/**
 * Post-edit diagnostics — when a turn's tool execution edits TS/JS source,
 * diff language-intel diagnostics against the op's per-file baseline and
 * inject ONLY the NEW errors as same-turn feedback, so the model sees "your
 * edit introduced these type errors" immediately instead of at build time.
 * Zero noise on files that were already red.
 *
 * Baseline: language-intel reads from DISK, so the baseline is taken in
 * afterModelCall, when the turn's tool calls are known but not yet run — the
 * files they will write are still as they were. That is each file's PRE-edit
 * state, so the first edit's own errors report too (the baseline used to be
 * taken after the first edit, which hid exactly those, 2026-11-06). A file the
 * call creates has an empty baseline. A file written by something the hook
 * cannot see coming falls back to its first post-edit check as the baseline,
 * reporting nothing that time. Every later check reports only diagnostics NOT
 * in the baseline, matched by code + message (line/col shift with every edit,
 * so they are deliberately not part of the identity). The baseline is
 * immutable for the op: an introduced-and-still-unfixed error re-reports on
 * each later edit of that file — each turn's new errors matter. A clean
 * post-edit result is silence, not praise.
 *
 * All lanes — no `when` predicate, mirroring verify-gate's reasoning: coding
 * tasks arrive most often as interactive chat, and an edit that breaks the
 * type-check is equally wrong there.
 *
 * Fail-open everywhere: any language-intel fault logs a warning and the turn
 * proceeds untouched. This middleware must NEVER block or fail a turn.
 * Disable with LAX_POST_EDIT_DIAGNOSTICS=0.
 */
import { existsSync } from "node:fs";
import type { CanonicalLoopContext, CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { isDispatchFailure } from "../types.js";
import { changedPathsHere } from "../../security/layer/other-computer.js";
import { getLanguageIntel, type FileDiagnostic } from "../../language-intel/index.js";
import { resolveAgentPath } from "../../workspace/paths.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("canonical-loop.post-edit-diagnostics");

/** Cap on diagnostics shown in one injection — enough to act on, not a dump. */
const MAX_REPORTED = 10;

/** Cap on baseline-tracked files per op. Far above any real op's distinct-file
 *  count (same backstop posture as verify-gate's MAX_EDITED_PATHS); a file past
 *  the cap simply never reports, which is the fail-open direction. */
const MAX_TRACKED_FILES = 200;

interface PostEditDiagState {
  /** Resolved file path → diagnostic keys captured on the file's FIRST
   *  post-edit fire this op. Cleared with the rest of the per-op middleware
   *  state on op-terminal (clearMiddlewareStateForOp). */
  baselines: Map<string, Set<string>>;
  /** Resolved file path → INTRODUCED (non-baseline) errors present at the
   *  file's most recent check. Set/cleared on every post-baseline fire for
   *  the file, so it always reflects the last look the language service got.
   *  An error fixed INDIRECTLY (by editing a different file, or via bash)
   *  isn't observed by the edit hook, so the read path re-verifies: the
   *  accessors below re-run getDiagnostics on files with entries and prune
   *  what no longer reproduces before answering — no phantom red gates. */
  outstanding: Map<string, FileDiagnostic[]>;
  /** Resolved file path → TOTAL error count (baseline errors included) at the
   *  file's most recent check. Feeds opEditedFilesLspClean: pre-existing red
   *  honestly defeats "clean" even though it's never re-reported as new. */
  lastErrorCounts: Map<string, number>;
}

function createPostEditDiagState(): PostEditDiagState {
  return { baselines: new Map(), outstanding: new Map(), lastErrorCounts: new Map() };
}

// ── Read-only queries over the per-op state (no duplication elsewhere) ──────
// Timing contract for consumers: this state is written by this module's
// afterToolExecution hook (registry order 245) and pruned by the re-verifying
// accessors below. The readers run at done-claim time — verify-gate's
// afterModelCall wrap-up check (a turn with ZERO tool calls, so no
// afterToolExecution fires that turn) and the orchestrator build-verify gate
// (between turns) — so there is no same-turn read/write race with the hook.

/** Re-verify the recorded outstanding entries against a FRESH language-service
 *  pass over exactly the files that hold entries (services are warm — measured
 *  18-35ms/file). An error fixed indirectly (edit to another file, or a bash
 *  write) no longer reproduces, so its entry is pruned and the pruning sticks
 *  in the stored state. Kept entries are refreshed to the current diagnostic
 *  (line/col shift with edits; identity is diagKey). */
async function reverifyOutstanding(state: PostEditDiagState): Promise<void> {
  const files = [...state.outstanding.keys()];
  const all = await getLanguageIntel().getDiagnostics(files);
  const currentByFile = new Map<string, FileDiagnostic[]>();
  for (const d of all) {
    if (d.severity !== "error") continue;
    const bucket = currentByFile.get(d.file);
    if (bucket) bucket.push(d);
    else currentByFile.set(d.file, [d]);
  }
  for (const file of files) {
    const current = currentByFile.get(file) ?? [];
    const currentByKey = new Map(current.map((d) => [diagKey(d), d]));
    const kept: FileDiagnostic[] = [];
    for (const recorded of state.outstanding.get(file) ?? []) {
      const match = currentByKey.get(diagKey(recorded));
      if (match !== undefined && !kept.includes(match)) kept.push(match);
    }
    if (kept.length > 0) state.outstanding.set(file, kept);
    else state.outstanding.delete(file);
    // This re-check is now the file's most recent verdict — keep the
    // lsp-clean signal coherent with it.
    state.lastErrorCounts.set(file, current.length);
  }
}

/** All introduced-and-still-unresolved errors across the op's edited files,
 *  RE-VERIFIED against the language service before answering (see
 *  reverifyOutstanding). Fail-open: a language-intel fault answers [] — this
 *  signal drives gates and must never phantom-red on a fault. */
export async function opOutstandingIntroducedErrors(opId: string): Promise<FileDiagnostic[]> {
  const state = getMiddlewareState<PostEditDiagState>(
    opId, "post-edit-diagnostics", createPostEditDiagState,
  );
  if (state.outstanding.size === 0) return [];
  try {
    await reverifyOutstanding(state);
  } catch (err) {
    logger.warn(
      `fail-open: outstanding re-verify failed — answering no outstanding errors: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  return [...state.outstanding.values()].flat();
}

/** True when the op has introduced type errors it has not resolved, per a
 *  fresh re-verify (never stale per-file state). */
export async function opHasOutstandingIntroducedErrors(opId: string): Promise<boolean> {
  return (await opOutstandingIntroducedErrors(opId)).length > 0;
}

/** True when every edited-and-checked TS/JS file was fully error-free
 *  (pre-existing errors included) at its most recent check. False when the op
 *  never had a file diagnosed — absence of evidence is not clean. WEAK
 *  positive evidence by design (see "lsp-clean" in claim-grounding.ts). */
export function opEditedFilesLspClean(opId: string): boolean {
  const state = getMiddlewareState<PostEditDiagState>(
    opId, "post-edit-diagnostics", createPostEditDiagState,
  );
  if (state.lastErrorCounts.size === 0) return false;
  for (const count of state.lastErrorCounts.values()) {
    if (count > 0) return false;
  }
  return true;
}

/** Identity of a diagnostic for baseline matching: code + whitespace-normalized
 *  message. File is the map key above; line/col are deliberately excluded —
 *  they shift with every edit. */
function diagKey(d: FileDiagnostic): string {
  return `${d.code}::${d.message.replace(/\s+/g, " ").trim()}`;
}

/** Resolved paths of files written by SUCCESSFUL calls this turn — every path
 *  a call's declared specs create or edit (changedPathsHere), as
 *  verify-gate's buildActions reads them — filtered to languages language-intel
 *  supports. Dispatch status from the toolCallId-matched result (a failed or
 *  cancelled edit changed nothing worth diagnosing). */
function editedSupportedFiles(ctx: CanonicalLoopContext, onlySucceeded = true): string[] {
  const statusById = new Map(ctx.toolResults.map((tr) => [tr.toolCallId, tr.status]));
  const intel = getLanguageIntel();
  const out: string[] = [];
  for (const tc of ctx.toolCalls) {
    const status = statusById.get(tc.toolCallId);
    if (onlySucceeded && (isDispatchFailure(status) || status === "cancelled")) continue;
    for (const raw of changedPathsHere(tc.tool, (tc.args ?? {}) as Record<string, unknown>, ctx.op.sessionId).writes) {
      const resolved = resolveAgentPath(raw);
      if (!intel.supports(resolved)) continue;
      if (!out.includes(resolved)) out.push(resolved);
    }
  }
  return out;
}

function formatInjection(fresh: FileDiagnostic[]): string {
  const shown = fresh.slice(0, MAX_REPORTED);
  const lines = shown.map((d) => `${d.file}:${d.line}:${d.column} — TS${d.code}: ${d.message}`);
  const overflow =
    fresh.length > MAX_REPORTED ? `\n(+${fresh.length - MAX_REPORTED} more not shown)` : "";
  return (
    "Your edits this turn introduced NEW compile/type errors that were not present before them — " +
    "fix these before proceeding:\n" +
    lines.join("\n") +
    overflow
  );
}

function errorsByFileOf(all: FileDiagnostic[]): Map<string, FileDiagnostic[]> {
  const errorsByFile = new Map<string, FileDiagnostic[]>();
  for (const d of all) {
    if (d.severity !== "error") continue;
    const bucket = errorsByFile.get(d.file);
    if (bucket) bucket.push(d);
    else errorsByFile.set(d.file, [d]);
  }
  return errorsByFile;
}

export const postEditDiagnosticsMiddleware: CanonicalMiddleware = {
  name: "post-edit-diagnostics",

  // afterModelCall: the turn's calls are known and not yet run, so the files
  // they will write are still as they were — each one's baseline, taken once
  // per op. Never a directive: this hook only records.
  async afterModelCall(ctx) {
    if (process.env.LAX_POST_EDIT_DIAGNOSTICS === "0") return { kind: "continue" };
    try {
      const state = getMiddlewareState<PostEditDiagState>(ctx.op.id, "post-edit-diagnostics", createPostEditDiagState);
      const files = editedSupportedFiles(ctx, false).filter((f) => !state.baselines.has(f));
      if (files.length === 0) return { kind: "continue" };
      const existing = files.filter((f) => existsSync(f));
      const errorsByFile = errorsByFileOf(existing.length > 0 ? await getLanguageIntel().getDiagnostics(existing) : []);
      for (const file of files) {
        if (state.baselines.size >= MAX_TRACKED_FILES) break;
        const errors = errorsByFile.get(file) ?? [];
        state.baselines.set(file, new Set(errors.map(diagKey)));
        state.lastErrorCounts.set(file, errors.length);
      }
    } catch (err) {
      // Fail-open: without a baseline the post-edit check falls back to its first look.
      logger.warn(`fail-open: pre-edit baseline failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { kind: "continue" };
  },

  // afterToolExecution: the edits are on disk, and a nudge from this hook is
  // the same injection channel post-commit uses — a user op_message the model
  // sees on its next step. Fires at most once per turn (one hook invocation);
  // no per-op cap, each turn's new errors matter.
  async afterToolExecution(ctx) {
    if (process.env.LAX_POST_EDIT_DIAGNOSTICS === "0") return { kind: "continue" };
    try {
      const files = editedSupportedFiles(ctx);
      if (files.length === 0) return { kind: "continue" };

      const state = getMiddlewareState<PostEditDiagState>(
        ctx.op.id,
        "post-edit-diagnostics",
        createPostEditDiagState,
      );

      const errorsByFile = errorsByFileOf(await getLanguageIntel().getDiagnostics(files));

      const fresh: FileDiagnostic[] = [];
      for (const file of files) {
        const errors = errorsByFile.get(file) ?? [];
        const baseline = state.baselines.get(file);
        if (baseline === undefined) {
          // No pre-edit baseline (afterModelCall did not see this write
          // coming, or failed): this first look is the baseline, reporting nothing.
          if (state.baselines.size < MAX_TRACKED_FILES) {
            state.baselines.set(file, new Set(errors.map(diagKey)));
            state.lastErrorCounts.set(file, errors.length);
          }
          continue;
        }
        const freshForFile = errors.filter((d) => !baseline.has(diagKey(d)));
        // Refresh the read-only-query maps: this check is now the file's most
        // recent language-service verdict (total red count + introduced set).
        state.lastErrorCounts.set(file, errors.length);
        if (freshForFile.length > 0) state.outstanding.set(file, freshForFile);
        else state.outstanding.delete(file);
        fresh.push(...freshForFile);
      }

      if (fresh.length === 0) return { kind: "continue" };
      return {
        kind: "nudge",
        next: "carry-on",
        reason: "post-edit-diagnostics",
        message: formatInjection(fresh),
      };
    } catch (err) {
      // Fail-open: diagnostics are advisory; a language-intel fault must never
      // block the turn.
      logger.warn(
        `fail-open: diagnostics diff failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { kind: "continue" };
    }
  },
};
