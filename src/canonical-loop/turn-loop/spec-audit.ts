// Spec-audit gate (grok-lift pick #4 — the completeness gate).
//
// The documented residual failure the executable gates can't reach:
// build-green ≠ complete. A cleanup that leaves a live user-facing string the
// request said to remove, a request that named three changes and got two —
// every compiler/test/probe gate passes, because none of them re-reads the
// REQUEST. This gate does: at a done-claim, ONE fresh-context call (see
// classifiers/done-claim-audit.ts) where the SAME active model re-reads the
// original request against the op's actual changes — a git diff when
// available, final file contents otherwise — with the conversation hidden, so
// it cannot inherit the worker's own rationalizations about why the work is
// done.
//
// Called from decide-outcome when terminalReason === "done" AND the op edited
// source, AFTER the executable gates (render/build/spec-probe) so the audit
// never duplicates what ground truth already caught. NUDGE-ONLY, never a block
// and never a label demotion: the auditor is fallible model opinion, so its
// only power is ONE capped retry nudge naming the unmet items. Fires at most
// once per op — whatever the model does with the nudge stands. Everything
// degrades to a no-op (today's behavior) on any failure; disable via
// LAX_SPEC_AUDIT=0. Per-op state cleared on op terminal via
// clearSpecAuditStateForOp (state-machine.ts).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { opEditedSourcePaths } from "../middlewares/verify-gate.js";
import { opRequestText, appliedRedirectTexts } from "../store.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { resolveAgentPath } from "../../workspace/paths.js";
import { auditDoneClaim, AUDIT_EVIDENCE_LIMIT } from "../../classifiers/done-claim-audit.js";
import { collectDiffEvidence } from "./diff-evidence.js";
import { locateNamedPath, pathsNamedIn, rootsNamedIn } from "./request-named-paths.js";
import { createLogger } from "../../logger.js";
import { readingNote, type ReadingNote } from "./decide-outcome-gate-contract.js";
import type { Op } from "../../ops/types.js";

const logger = createLogger("canonical-loop.spec-audit");

const MIN_REQUEST_CHARS = 12;

// One audit per op, whatever the verdict — a fresh done-claim after the nudge
// is NOT re-audited (the model already answered the findings; re-auditing
// would loop opinion against opinion). Marked BEFORE the LLM call so a
// provider failure also short-circuits future done-claims, mirroring
// spec-probes' null-cache.
const AUDITED = new Set<string>();

export function clearSpecAuditStateForOp(opId: string): void {
  AUDITED.delete(opId);
}

/** Test-only — drop all per-op spec-audit state. */
export function _resetSpecAuditState(): void {
  AUDITED.clear();
}

/**
 * The op's changes, as the auditor will see them — completeness findings
 * ("a live X remains") only need final state, so the shared collector's
 * diff-first / contents-fallback shape (diff-evidence.ts) is exactly right
 * here unmodified.
 */
async function defaultCollectEvidence(absPaths: string[], signal?: AbortSignal): Promise<string> {
  return collectDiffEvidence(absPaths, AUDIT_EVIDENCE_LIMIT, signal);
}

/**
 * The paths the request names, as they stand on disk when the done-claim
 * lands. The diff shows only what `write` and `edit` touched; a deliverable a
 * shell command created (`cp`, a script's output, a build) is invisible there,
 * and the auditor called such files missing four times in one Terminal-Bench
 * run (openssl-selfsigned-cert, mteb-leaderboard, reshard-c4-data,
 * 2026-10-29). Goes AHEAD of the diff so the head-truncation never cuts it.
 */
const NAMED_HEAD_CHARS = 400;
const NAMED_READ_MAX_BYTES = 200_000;

export function describeNamedPath(abs: string): string {
  try {
    const st = statSync(abs);
    if (st.isDirectory()) return `directory, ${readdirSync(abs).length} entries`;
    if (!st.isFile()) return "exists";
    if (st.size > NAMED_READ_MAX_BYTES) return `file, ${st.size} bytes`;
    const head = readFileSync(abs, "utf-8").slice(0, NAMED_HEAD_CHARS).replace(/\r?\n/g, " ⏎ ");
    return `file, ${st.size} bytes; begins: ${head}`;
  } catch {
    return "does not exist";
  }
}

export function namedPathEvidence(
  request: string,
  resolve: (p: string) => string,
  describe: (abs: string) => string = describeNamedPath,
): string {
  const roots = rootsNamedIn(request);
  const lines: string[] = [];
  for (const p of pathsNamedIn(request)) {
    const found = locateNamedPath(p, roots, resolve);
    if (!found) continue; // outside anything the agent may reach: not evidence
    lines.push(`${p}: ${describe(found.abs)}`);
  }
  if (lines.length === 0) return "";
  return `FILES THE REQUEST NAMES, AS THEY ARE ON DISK NOW (however they were made):\n${lines.join("\n")}`;
}

// What the auditor was shown is part of the note: outside a git repository it
// reads the contents of the first few edited files, and on the 2026-12-11
// scoreboard both of its findings were files it had not been shown ("no test
// files are shown among the changes").
function formatUnmetForAgent(unmet: string[]): ReadingNote {
  return readingNote({
    basis:
      `A model re-read your original request with fresh eyes against the changes it was shown: ` +
      `a git diff of the files you edited, or the contents of the first few where there is no ` +
      `repository. It saw no conversation, no command you ran, and no file outside those.`,
    finding:
      `It lists these requested items as not visible in what it was shown:\n\n` +
      unmet.map((u, i) => `  ${i + 1}. ${u}`).join("\n"),
  });
}

export interface SpecAuditGateResult {
  /** The reading for the next turn's user message (empty if none). */
  nudge: ReadingNote | "";
  /** True when the gate is suppressing this turn's terminal "done" for one retry. */
  shouldRetry: boolean;
  /** The audit reached the auditor: what spends its once-per-op chance. */
  ran?: boolean;
}

export interface SpecAuditOptions {
  editedPaths?: string[];
  audit?: typeof auditDoneClaim;
  collectEvidence?: (absPaths: string[], signal?: AbortSignal) => Promise<string>;
  /** How a path the request names is described (describeNamedPath). */
  describeNamedPath?: (abs: string) => string;
  signal?: AbortSignal;
  /** Started early beside the other finishing checks (finishing-checks.ts): do
   *  not mark the op audited here; the gate that uses the result does
   *  (markSpecAudited), so a result dropped because an earlier check sent the
   *  work back leaves the audit to run on the next "done". */
  deferMark?: boolean;
}

/** Record that the op's one audit is spent (a deferred run's result was used). */
export function markSpecAudited(opId: string): void {
  AUDITED.add(opId);
}

const NO_RETRY: SpecAuditGateResult = { nudge: "", shouldRetry: false };

/**
 * Decide whether to suppress this turn's terminal "done" by auditing the op's
 * changes against the user's original request in a fresh context.
 *
 * Contract (the caller enforces the entry gate):
 *   - Call only when terminalReason === "done" and the op edited source.
 *   - Audits ONCE per op; a null verdict (classifier down, unparseable) or an
 *     all-met verdict degrades to today's behavior — NEVER a false nudge.
 *   - Records nothing into the outcome ledger — a fallible auditor must never
 *     demote the label. Its only power is one retry nudge naming unmet items.
 */
export async function runSpecAuditGate(op: Op, opts: SpecAuditOptions = {}): Promise<SpecAuditGateResult> {
  if (AUDITED.has(op.id)) return NO_RETRY;

  const raw = opts.editedPaths ?? opEditedSourcePaths(op.id);
  if (raw.length === 0) return NO_RETRY;
  let request = opRequestText(op.id).trim();
  if (request.length < MIN_REQUEST_CHARS) return NO_RETRY;
  // The request the audit re-reads is the WHOLE ask: mid-op redirect
  // instructions are amendments to it, and they used to vanish from every
  // gate once consumed (one-slot column cleared on apply, prompt row
  // transport-only). A worker that narrates compliance with a redirect but
  // never edits the code sailed through here because the audited request
  // never mentioned the amendment — 2026-07-13, "make sure its not dark
  // theme" → four theme:'dark' defaults untouched → MET.
  const amendments = appliedRedirectTexts(op.id);
  if (amendments.length > 0) {
    request += `\n\nMid-build user amendments (each must be satisfied like the request above):\n` +
      amendments.map((t, i) => `${i + 1}. ${t}`).join("\n");
  }

  const sessionId = getSessionForOp(op.id);
  const abs = raw.map((p) => resolveAgentPath(p, sessionId));

  const collect = opts.collectEvidence ?? defaultCollectEvidence;
  let evidence = "";
  try {
    evidence = (await collect(abs, opts.signal)).trim();
  } catch (e) {
    logger.debug(`op=${op.id} evidence collection failed (${(e as Error).message}) — gate is a no-op`);
    return NO_RETRY;
  }
  if (evidence.length === 0) {
    logger.debug(`op=${op.id} no diff and no readable edited file — gate is a no-op`);
    return NO_RETRY;
  }
  const named = namedPathEvidence(request, (p) => resolveAgentPath(p, sessionId), opts.describeNamedPath);
  if (named) evidence = `${named}\n\n${evidence}`;

  if (!opts.deferMark) AUDITED.add(op.id);
  const audit = opts.audit ?? auditDoneClaim;
  const unmet = await audit({ userRequest: request, evidence, signal: opts.signal });
  if (unmet === null) {
    // Name the no-op: a silent null made a benchmark arm undiagnosable once
    // before (spec-probes, opus 2026-07-02).
    logger.info(`op=${op.id} audit returned no verdict (classifier unavailable or unparseable) — gate is a no-op for this op`);
    return { ...NO_RETRY, ran: true };
  }
  logger.info(`op=${op.id} fresh-context request audit → ${unmet.length === 0 ? "MET" : `${unmet.length} unmet item(s)`}`);
  if (unmet.length === 0) return { ...NO_RETRY, ran: true };

  return { nudge: formatUnmetForAgent(unmet), shouldRetry: true, ran: true };
}
