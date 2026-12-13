// Regression-audit gate — the sixth completion gate.
//
// Complements spec-audit (did the diff satisfy the explicit REQUEST?) with a
// different question a completeness check structurally cannot ask: did the
// diff introduce a regression or risk nothing in the request would ever
// mention? Motivated by the 2026-09-09 CRM job-segments incident: the op's
// own build+tests were green and spec-audit had nothing to flag (the request
// WAS satisfied), yet the diff (a) silently broke an untouched page's query
// behavior, (b) leaked payment data to a less-privileged client payload
// behind client-side-only masking, (c) added a catch block that misattributed
// real failures, and (d) weakened two test assertions to make its own suite
// pass. A human only caught it by manually switching to a second model and
// asking it cold to audit the diff.
//
// Same fresh-context lever as spec-audit (conversation hidden, diff-only),
// PLUS one thing spec-audit deliberately doesn't need: a best-effort grep for
// OTHER files in the repo that reference an export/table the diff changed —
// evidence a single-op diff can never contain on its own, and exactly what
// would have surfaced the schedule-page breakage before the user found it.
//
// Audit model: by default the SAME active model with fresh eyes — spec-audit's
// proven lever ("the decorrelation lever is CONTEXT control, not a smarter
// model"). Opt-in: the regressionAuditProvider/regressionAuditModel settings
// route this ONE gate to a genuinely different, user-chosen provider instead
// (classifiers/regression-audit.ts's providerOverride). Never silent, never
// the default, and any failure to resolve it degrades to the same-model path
// — see resolve-regression-audit-provider.ts.
//
// NUDGE-ONLY, same contract as every gate in this chain: never a block, never
// a label demotion, at most one retry nudge per op, degrades to a no-op on
// any failure. Disable via LAX_REGRESSION_AUDIT=0. Per-op state cleared on op
// terminal via clearRegressionAuditStateForOp (state-machine.ts, alongside
// clearSpecAuditStateForOp).

import { dirname } from "node:path";
import { opEditedSourcePaths } from "../middlewares/verify-gate.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { resolveAgentPath } from "../../workspace/paths.js";
import { auditRegressionRisk, AUDIT_EVIDENCE_LIMIT } from "../../classifiers/regression-audit.js";
import { resolveRegressionAuditProvider } from "../../providers/resolve-regression-audit-provider.js";
import { cagedGit, collectDiffEvidence } from "./diff-evidence.js";
import { createLogger } from "../../logger.js";
import { readingNote, type ReadingNote } from "./decide-outcome-gate-contract.js";
import type { Op } from "../../ops/types.js";

const logger = createLogger("canonical-loop.regression-audit");

// One audit per op, whatever the verdict — mirrors spec-audit's AUDITED set
// exactly, and deliberately a SEPARATE Set: the two gates are independent
// questions and a done-claim can legitimately re-arm one without the other.
const AUDITED = new Set<string>();

export function clearRegressionAuditStateForOp(opId: string): void {
  AUDITED.delete(opId);
}

/** Test-only — drop all per-op regression-audit state. */
export function _resetRegressionAuditState(): void {
  AUDITED.clear();
}

const GREP_TIMEOUT_MS = 15_000;
const MAX_IDENTIFIERS = 12;
const MAX_CONSUMER_FILES = 8;
const MAX_LINES_PER_CONSUMER = 4;
const MAX_CONSUMER_LINE_CHARS = 200;
/** Source files searched for consumers, from the top of the repository. */
const CONSUMER_PATHSPECS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "svelte", "py", "go", "rs", "java", "kt", "rb", "php", "cs", "swift"]
  .map((ext) => `:(top,glob)**/*.${ext}`);

// Best-effort: what the diff changed that other files can call. A top-level
// declaration on an added line (exported or not: CommonJS and Python export
// by other means), a Drizzle-style table, and the function git names in a
// hunk's header, which is how a change inside a function body is found (most
// behavior changes never touch the signature line; until 2026-12-12 those
// found nothing). Narrow on purpose: a missed identifier just means the
// consumer section is shorter, never wrong, which matches the gate's
// bias-to-no-finding posture.
const DECLARATION = /(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|let|var|def|func|fn|pub\s+fn)\s+(\w+)/;
const IDENTIFIER_PATTERNS: RegExp[] = [
  // Top level only (no indent after the +): a local inside a body is no one else's to call.
  new RegExp(`^\\+${DECLARATION.source}`),
  /^\+.*\bpgTable\(\s*["'`](\w+)["'`]/,
];
/** `@@ -1,4 +1,4 @@ function getUser(id) {`: the enclosing declaration git shows. */
const HUNK_CONTEXT = /^@@ [^@]* @@\s*(.*)$/;
const HUNK_DECLARATION = new RegExp(`^\\s*${DECLARATION.source}`);
/** A top-level declaration on any line of a hunk: added, removed or context. */
const TOP_LEVEL_DECLARATION = new RegExp(`^[ +-]${DECLARATION.source}`);

export function extractChangedIdentifiers(diffText: string): string[] {
  const found = new Set<string>();
  // The top-level declaration a changed line sits under: the nearest one above
  // it in the hunk (context lines count), else the one git names in the hunk's
  // header (empty when the hunk starts at the top of the file).
  let enclosing: string | undefined;
  for (const line of diffText.split("\n")) {
    for (const re of IDENTIFIER_PATTERNS) {
      const m = re.exec(line);
      if (m?.[1]) found.add(m[1]);
    }
    const header = HUNK_CONTEXT.exec(line);
    if (header) { enclosing = HUNK_DECLARATION.exec(header[1])?.[1]; continue; }
    if (/^(\+\+\+|---) /.test(line) || line.startsWith("diff --git ")) { enclosing = undefined; continue; }
    enclosing = TOP_LEVEL_DECLARATION.exec(line)?.[1] ?? enclosing;
    if (enclosing && /^[+-]/.test(line)) found.add(enclosing);
    if (found.size >= MAX_IDENTIFIERS) break;
  }
  return [...found].slice(0, MAX_IDENTIFIERS);
}

/**
 * Best-effort blast-radius evidence: other tracked files that reference a
 * symbol/table the diff added or changed, but were not themselves part of
 * this op's edits. NOT proof of breakage on its own — the audit prompt is
 * explicit that this list only says where to look. Empty string on any
 * failure (not a git repo, grep errors, no identifiers) — never blocks the
 * evidence collection this rides alongside.
 */
export async function defaultFindConsumers(
  identifiers: string[],
  editedAbsPaths: string[],
  signal?: AbortSignal,
): Promise<string> {
  if (identifiers.length === 0 || editedAbsPaths.length === 0) return "";
  const pattern = identifiers.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  try {
    const out = await cagedGit(
      ["grep", "-n", "-w", "--full-name", "-E", "-e", pattern, "--", ...CONSUMER_PATHSPECS],
      dirname(editedAbsPaths[0]), GREP_TIMEOUT_MS, signal,
    );
    if (out === null) return "";
    const editedNormalized = editedAbsPaths.map((p) => p.replace(/\\/g, "/"));
    const byFile = new Map<string, string[]>();
    for (const row of out.split("\n")) {
      const m = /^(.+?):(\d+):(.*)$/.exec(row.trim());
      if (!m) continue;
      const file = m[1].replace(/\\/g, "/");
      if (editedNormalized.some((edited) => edited.endsWith(`/${file}`) || edited === file)) continue;
      if (!byFile.has(file) && byFile.size >= MAX_CONSUMER_FILES) continue;
      const lines = byFile.get(file) ?? [];
      if (lines.length < MAX_LINES_PER_CONSUMER) lines.push(`    ${m[2]}: ${m[3].trim().slice(0, MAX_CONSUMER_LINE_CHARS)}`);
      byFile.set(file, lines);
    }
    if (byFile.size === 0) return "";
    // The lines themselves, not just the file names: the auditor may flag a
    // consumer only when its usage is shown to conflict, and a bare name
    // never showed one (2026-12-12).
    return (
      `OTHER FILES USING SOMETHING THE DIFF CHANGED (not part of this diff; their lines that ` +
      `use it — NOT proof of breakage on their own, only where to look):\n` +
      [...byFile].map(([file, lines]) => `- ${file}\n${lines.join("\n")}`).join("\n")
    );
  } catch {
    return "";
  }
}

async function defaultCollectEvidence(absPaths: string[], signal?: AbortSignal): Promise<string> {
  const diff = await collectDiffEvidence(absPaths, AUDIT_EVIDENCE_LIMIT, signal);
  if (diff.length === 0) return "";
  const identifiers = extractChangedIdentifiers(diff);
  const consumers = await defaultFindConsumers(identifiers, absPaths, signal);
  return consumers ? `${diff}\n\n${consumers}` : diff;
}

// Outside a git repository the auditor reads whole files, not a diff, so it
// cannot tell what the op changed from what was already there: on the
// 2026-12-11 scoreboard it reported the formatting of a function a rename had
// not touched, and the model rewrote it.
function formatFindingsForAgent(findings: string[]): ReadingNote {
  return readingNote({
    basis:
      `A second fresh-eyes pass by a model read the changes it was shown (a git diff of the files ` +
      `you edited, or their contents where there is no repository) for regressions the request ` +
      `never mentioned. It saw no conversation and ran nothing, and where it read whole files it ` +
      `could not tell your change from code that was already there.`,
    finding: `It reports:\n\n` + findings.map((f, i) => `  ${i + 1}. ${f}`).join("\n"),
  });
}

export interface RegressionAuditGateResult {
  /** The reading for the next turn's user message (empty if none). */
  nudge: ReadingNote | "";
  /** True when the gate is suppressing this turn's terminal "done" for one retry. */
  shouldRetry: boolean;
  /** The audit reached the auditor: what spends its once-per-op chance. */
  ran?: boolean;
}

export interface RegressionAuditOptions {
  editedPaths?: string[];
  audit?: typeof auditRegressionRisk;
  collectEvidence?: (absPaths: string[], signal?: AbortSignal) => Promise<string>;
  resolveProviderOverride?: typeof resolveRegressionAuditProvider;
  signal?: AbortSignal;
  /** Started early beside the other finishing checks: the gate that uses the
   *  result marks the op audited (markRegressionAudited), as in spec-audit.ts. */
  deferMark?: boolean;
}

/** Record that the op's one audit is spent (a deferred run's result was used). */
export function markRegressionAudited(opId: string): void {
  AUDITED.add(opId);
}

const NO_RETRY: RegressionAuditGateResult = { nudge: "", shouldRetry: false };

/**
 * Decide whether to suppress this turn's terminal "done" by auditing the op's
 * diff for regression risk in a fresh context.
 *
 * Contract (the caller enforces the entry gate):
 *   - Call only when terminalReason === "done" and the op edited source.
 *   - Audits ONCE per op; a null verdict (classifier down, unparseable) or an
 *     empty-findings verdict degrades to today's behavior — NEVER a false nudge.
 *   - Records nothing into the outcome ledger — a fallible auditor must never
 *     demote the label. Its only power is one retry nudge naming the findings.
 */
export async function runRegressionAuditGate(op: Op, opts: RegressionAuditOptions = {}): Promise<RegressionAuditGateResult> {
  if (AUDITED.has(op.id)) return NO_RETRY;

  const raw = opts.editedPaths ?? opEditedSourcePaths(op.id);
  if (raw.length === 0) return NO_RETRY;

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

  if (!opts.deferMark) AUDITED.add(op.id);

  const resolveOverride = opts.resolveProviderOverride ?? resolveRegressionAuditProvider;
  let providerOverride: Awaited<ReturnType<typeof resolveRegressionAuditProvider>>;
  try {
    providerOverride = await resolveOverride();
  } catch (e) {
    logger.debug(`op=${op.id} audit-provider override resolution failed (${(e as Error).message}) — same-model audit`);
    providerOverride = null;
  }

  const audit = opts.audit ?? auditRegressionRisk;
  const findings = await audit({ evidence, signal: opts.signal, providerOverride: providerOverride ?? undefined });
  if (findings === null) {
    logger.info(`op=${op.id} regression audit returned no verdict (classifier unavailable or unparseable) — gate is a no-op for this op`);
    return { ...NO_RETRY, ran: true };
  }
  logger.info(`op=${op.id} fresh-context regression audit (provider=${providerOverride?.provider ?? "same-model"}) → ${findings.length === 0 ? "clean" : `${findings.length} finding(s)`}`);
  if (findings.length === 0) return { ...NO_RETRY, ran: true };

  return { nudge: formatFindingsForAgent(findings), shouldRetry: true, ran: true };
}
