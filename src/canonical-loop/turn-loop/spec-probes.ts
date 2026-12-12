// Spec-probe gate (grok-lift pick #1, the flagship — execution half).
//
// The documented residual failure: a coding model ships code that compiles but
// is behaviorally wrong, and its OWN self-tests share the same blind spot
// because it wrote them while looking at its implementation. The decorrelation
// lever is CONTEXT control, not a smarter model: the SAME active model (Grok
// checks Grok, Gemini checks Gemini — routed through the active provider by
// oracle-probe-gen) authors an acceptance check while it sees ONLY the task
// spec + the file NAMES, never the code. This gate then EXECUTES that probe so a
// failure is ground truth (a real traceback), not more fallible model opinion.
//
// Called from decide-outcome when terminalReason === "done" AND the op edited
// source — regardless of whether the model self-verified, because a passing
// self-test is exactly the blind spot we're decorrelating from. Same shape as
// build-verify (orchestrator runs a check between turns, injects the result as
// the next turn's user message) but the check is a spec-derived behavioral
// probe, not the project compiler.
//
// NUDGE-ONLY, never a block and never a label demotion: the probe's authorship
// is fallible (it guessed the API from a file name), so a probe that can't
// validly exercise the code — import error, wrong-symbol guess, unrunnable
// interpreter — is discarded as INVALID and NEVER counted red. Only a probe that
// RAN and tripped a spec assertion nudges. Everything degrades to null (today's
// behavior) on any failure. Per-op retry counter caps the loop; cleared on op
// terminal via clearSpecProbeStateForOp (state-machine.ts).

import { writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { opEditedSourcePaths } from "../middlewares/verify-gate.js";
import { opRequestText } from "../store.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { resolveAgentPath } from "../../workspace/paths.js";
import { generateOracleProbe, type OracleProbe, type ProbeLanguage } from "../../classifiers/oracle-probe-gen.js";
import { executeHarnessCommand } from "../../tool-execution/harness-exec.js";
import { checkVerdict } from "../../tool-execution/check-verdict.js";
import type { ToolResultStatus } from "../../types.js";
import { workspaceRoot } from "../../config.js";
import { removeLeftovers, snapshotTree } from "./probe-leftovers.js";
import { createLogger } from "../../logger.js";
import type { Op } from "../../ops/types.js";

const logger = createLogger("canonical-loop.spec-probes");

const MAX_RETRIES = 2;
const PROBE_TIMEOUT_MS = 30_000;
const NUDGE_BODY_LIMIT = 3000;

const RETRIES = new Map<string, number>();
// Per-op cache of the generated probe so a retry loop doesn't re-pay the LLM call
// each done-claim. A cached `null` means "no usable probe" (the author abstained,
// the classifier was unavailable, or a run proved the probe INVALID) — future
// gate calls short-circuit instead of regenerating or re-running a dud.
const PROBE_CACHE = new Map<string, OracleProbe | null>();

export function getSpecProbeRetries(opId: string): number {
  return RETRIES.get(opId) ?? 0;
}

function bumpSpecProbeRetries(opId: string): void {
  RETRIES.set(opId, (RETRIES.get(opId) ?? 0) + 1);
}

export function clearSpecProbeStateForOp(opId: string): void {
  RETRIES.delete(opId);
  PROBE_CACHE.delete(opId);
}

/** Test-only — drop all per-op spec-probe state. */
export function _resetSpecProbeState(): void {
  RETRIES.clear();
  PROBE_CACHE.clear();
}

// The probe's authorship was IMPLEMENTATION-BLIND, so a non-zero exit has two
// very different causes and only ONE is a real finding:
//   • the probe RAN and a spec assertion FAILED        → red (nudge)
//   • the probe couldn't validly exercise the code      → INVALID (discard)
// INVALID covers every way the author's guess-from-a-filename can miss: the
// module name is wrong (import error), the function/attribute name is wrong
// (Attribute/Name/Reference error), the signature is wrong (TypeError), the
// solution doesn't parse (SyntaxError), the interpreter can't load the file
// (ERR_MODULE_NOT_FOUND / unknown extension), or the command isn't there. Biasing
// these to INVALID is deliberate: a mis-guessed probe must degrade to silence,
// never false-red-nag a correct implementation. AssertionError is intentionally
// absent — that is the one signal we DO treat as a genuine behavioral miss.
const PROBE_INVALID_RE =
  /\b(ModuleNotFoundError|ImportError|No module named|SyntaxError|IndentationError|TabError|NameError|AttributeError|TypeError|ReferenceError|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_[A-Z_]+|Cannot find module|command not found|not found|No such file|ENOENT|Permission denied|Aborted)\b|Only URLs with a scheme|must be valid file:\/\/ URLs|Received protocol '/i;

// tsx reports a file it cannot parse as "Parse error <file>:<line>:<col>" and
// esbuild as "Transform failed with N error(s):" followed by "<file>:<line>:<col>:
// ERROR: ...", not SyntaxError. Read as red, a probe the author wrote
// unparseable told the model its correct code had a behavioral bug, twice, and
// the model spent its remaining 4 minutes hunting it (rounding-policy on qwen4,
// scoreboard 2026-12-11). Both match only when the file named is the probe
// itself (runProbe's `.lax-probe-*` name) and in the loader's exact casing: the
// code under test may have a parser of its own that throws "Parse error:
// unexpected token", and an assertion diff may quote those words. Either is a
// behavior the probe observed, so it stays red.
const PROBE_FILE_AT = String.raw`(?:[A-Za-z]:)?[^:\n]*\.lax-probe[^:\n]*:\d+:\d+`;
const PROBE_UNPARSEABLE_RE = new RegExp(
  String.raw`\bParse error ${PROBE_FILE_AT}|\bTransform failed with \d+ errors?:[ \t]*\r?\n[ \t]*${PROBE_FILE_AT}`,
);

const EXT: Record<ProbeLanguage, string> = { python: "py", node: "mjs", shell: "sh" };
// `python3 -B`: never write .pyc. Co-locating the probe next to the solution
// otherwise leaves a __pycache__ in the user's tree AND, worse, can serve STALE
// bytecode — if the model edits the solution and re-claims done within the pyc's
// mtime+size invalidation window, the probe would re-run the OLD code and
// false-red-nag a solution that was just corrected. -B sidesteps both.
//
// Node probes run under tsx (a runtime dependency): an app's logic is usually
// TypeScript, and plain `node` can't load a .ts module, so every probe of a TS
// project came back INVALID and was thrown away (2026-10-14). tsx runs plain JS
// unchanged. Forward slashes keep the quoted path intact in the shell.
const TSX_CLI = (() => {
  try {
    return createRequire(import.meta.url).resolve("tsx/cli").replace(/\\/g, "/");
  } catch {
    return null;
  }
})();
const RUNNER: Record<ProbeLanguage, string> = {
  python: "python3 -B",
  node: TSX_CLI ? `node "${TSX_CLI}"` : "node",
  shell: "sh",
};

const JS_FAMILY_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const UI_MODULE_RE = /\.[jt]sx$/i;
const ASSET_IMPORT_RE = /\bimport\s+(?:[^'"]*?\bfrom\s+)?['"][^'"]+\.(?:css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|woff2?)(?:\?[^'"]*)?['"]/;

/** The edited files a probe can load, or [] when none can. In a JS/TS project only
 *  plain modules qualify: a component (.jsx/.tsx) or a module that imports styles or
 *  assets needs the app's bundler, so a probe of it can only come back INVALID. Any
 *  other project keeps every edited file (python and shell probes load what they load). */
export function probeTargets(absPaths: readonly string[]): string[] {
  if (!absPaths.some((p) => JS_FAMILY_RE.test(p))) return [...absPaths];
  return absPaths.filter((p) => {
    if (!JS_FAMILY_RE.test(p) || UI_MODULE_RE.test(p)) return false;
    try {
      return !ASSET_IMPORT_RE.test(readFileSync(p, "utf-8"));
    } catch {
      return false;
    }
  });
}

export type ProbeVerdict = "pass" | "red" | "invalid";

/** The line of an INVALID run's output that says why: the line that names the
 *  error, not the first line. Node prints the throw site first
 *  (`node:internal/modules/run_main:107`), and that was all five INVALID
 *  probes of the 2026-11-13 run logged, so their cause could not be read. */
export function invalidCause(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => PROBE_INVALID_RE.test(l) || PROBE_UNPARSEABLE_RE.test(l) || /\b\w*Error\b|\bERR_[A-Z_]+/.test(l)) ?? lines[0] ?? "(no output)";
}

/**
 * Map a probe run to a verdict — the load-bearing anti-false-nag decision.
 *   - clean exit ("ok")                 → pass
 *   - non-error status (timeout/blocked/aborted) → invalid (environmental)
 *   - non-zero exit whose output looks like a probe-authoring miss → invalid
 *   - any other non-zero exit (a tripped spec assertion)           → red
 * Erring toward INVALID on ambiguity is intentional: a mis-guessed probe must
 * degrade to silence, never false-flag a correct implementation.
 */
export function classifyProbeRun(status: ToolResultStatus, output: string): ProbeVerdict {
  const verdict = checkVerdict(status);
  if (verdict === "passed") return "pass";
  if (verdict === "none") return "invalid";
  return PROBE_INVALID_RE.test(output) || PROBE_UNPARSEABLE_RE.test(output) || TYPEOF_MISS_RE.test(output) ? "invalid" : "red";
}

// A wrong-symbol guess that does NOT throw. In JS a missing export is just
// `undefined`, so a probe that asserts `typeof m.fn === 'function'` turns a
// guess at where the API lives into an AssertionError — red, for code that
// exports the function fine (it was imported from a module that re-exports
// nothing of it). The tell is the asserted value: the STRING 'undefined', the
// result of `typeof`, against a type name. A function that wrongly RETURNS
// undefined compares a value (bare `undefined`), not a type name, so it still
// counts red. Node's diff shape ("+ 'undefined'" over "- 'function'") and its
// one-line shape ("'undefined' !== 'function'") are both matched.
const TYPE_NAME = "(?:function|object|number|string|boolean|bigint|symbol)";
const TYPEOF_MISS_RE = new RegExp(
  `\\+ ?'undefined'\\s*[\\r\\n]+\\s*- ?'${TYPE_NAME}'|- ?'${TYPE_NAME}'\\s*[\\r\\n]+\\s*\\+ ?'undefined'|'undefined' !== '${TYPE_NAME}'`,
);

/**
 * Write the probe INTO the solution directory (a unique dotfile), run it there,
 * then delete it. Co-locating is what makes imports resolve for BOTH languages
 * without special flags: Python puts the script's own dir on sys.path[0] (so
 * `import wordy` finds wordy.py), and Node resolves an ESM relative `./x.js`
 * against the script file's dir — a probe written to /tmp could do neither. The
 * gate runs between turns and deletes the file immediately, so the model never
 * sees it (can't overfit to it) and nothing is left in the tree.
 */
export async function runProbe(probe: OracleProbe, solutionDir: string, opId: string, signal?: AbortSignal): Promise<{ verdict: ProbeVerdict; output: string }> {
  const fileName = `.lax-probe-${randomUUID().slice(0, 8)}.${EXT[probe.language]}`;
  const probePath = join(solutionDir, fileName);
  // The probe may create files while it runs (a deletion task's probe builds
  // the tree it then deletes); they land in the user's project. Everything new
  // after the run is removed — see probe-leftovers.ts.
  const before = snapshotTree(solutionDir);
  try {
    writeFileSync(probePath, probe.script, "utf-8");
    const r = await executeHarnessCommand({
      command: `${RUNNER[probe.language]} ${fileName}`,
      cwd: solutionDir,
      signal,
      timeoutMs: PROBE_TIMEOUT_MS,
      purpose: "spec-probe",
      opId,
    });
    return { verdict: classifyProbeRun(r.status, r.output), output: r.output };
  } catch (e) {
    return { verdict: "invalid", output: (e as Error).message };
  } finally {
    try { unlinkSync(probePath); } catch { /* best-effort — a dotfile that outlives a crash is harmless */ }
    const removed = removeLeftovers(solutionDir, before);
    if (removed.length) logger.info(`probe left ${removed.length} new path(s) in ${solutionDir}, removed: ${removed.join(", ")}`);
  }
}

// Declaration lines that define a module's public surface — Python defs/classes,
// JS/TS exports. Loose on purpose: a missed line just leaves that symbol
// unguessed (yesterday's behavior); a stray match adds one harmless line.
const SIG_LINE_RE = /^\s*(?:async\s+)?(?:def|class)\s+\w|^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let)\s*\w?/;
const MAX_SIG_LINES = 30;

/**
 * The solution's public API — its signature lines only, bodies stripped. Fed to
 * the probe author so it calls REAL names instead of guessing from a bare file
 * list (the dominant invalid class measured 2026-07-02: ModuleNotFound /
 * AttributeError / TypeError from invented APIs). Deliberate blindness
 * trade-off: names and arities are task-mandated surface (a stub / reviewer
 * would see them); the LOGIC — bodies, branches, values — stays hidden, which
 * is what decorrelation actually needs. Cost: a probe can no longer catch "the
 * model renamed the required API", a rarer miss than the invalids this ends.
 */
export function extractApiSurface(absPaths: readonly string[]): string {
  const lines: string[] = [];
  for (const p of absPaths.slice(0, 3)) {
    let text: string;
    try {
      text = readFileSync(p, "utf-8");
    } catch {
      continue;
    }
    const sigs = text.split("\n").filter((l) => SIG_LINE_RE.test(l));
    if (sigs.length === 0) continue;
    lines.push(`# ${basename(p)}`);
    for (const s of sigs) lines.push(s.replace(/\s*[{:]\s*$/, "").trimEnd());
    if (lines.length >= MAX_SIG_LINES) break;
  }
  return lines.slice(0, MAX_SIG_LINES).join("\n");
}

/** Pick the directory to run the probe in: the one holding the most edited source
 *  files (ties → first edited). That's where the solution module lives, so a
 *  co-located probe can import it. */
function primaryEditDir(absPaths: string[]): string | null {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const p of absPaths) {
    const dir = dirname(p);
    if (!counts.has(dir)) order.push(dir);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  if (order.length === 0) return null;
  let best = order[0];
  for (const dir of order) if ((counts.get(dir) ?? 0) > (counts.get(best) ?? 0)) best = dir;
  return best;
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function truncateHead(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const dropped = text.slice(limit).split("\n").length;
  return `${text.slice(0, limit)}\n… (truncated — ${dropped} more lines)`;
}

function formatProbeFailureForAgent(probe: OracleProbe, output: string): string {
  return (
    `An acceptance check derived from the task spec failed against your code.\n\n` +
    `Before accepting "done", the harness wrote a ${probe.language} check straight from the task ` +
    `description — WITHOUT seeing your implementation — and ran it. It failed with:\n\n` +
    "```\n" + truncateHead(output.trim(), NUDGE_BODY_LIMIT) + "\n```\n\n" +
    `Treat this as a bug in your code: re-read the spec for the behavior this case exercises, find ` +
    `where your code departs from it, and fix the logic. Then run the case yourself and show the ` +
    `result. The check was written without seeing your code, so its call or its expected value can ` +
    `occasionally be a guess; that is not a reason to stop. If after running the case you are sure ` +
    `the check expects something the spec does not say, keep the code, and show the command you ran, ` +
    `its output, and the spec text it matches. A quote alone does not settle a failing check. ` +
    `The check ran outside your workspace and is already gone, so there is no test file to edit or delete.`
  );
}

export interface SpecProbeGateResult {
  /** Formatted failure block for the next turn's user message (empty if none). */
  nudge: string;
  /** True when the gate is suppressing this turn's terminal "done" for one retry. */
  shouldRetry: boolean;
}

export interface SpecProbeOptions {
  editedPaths?: string[];
  /** The agent's workspace root (default: the real one). A probe never runs
   *  there: the root is the user's whole file tree, not a project. */
  workspaceRoot?: string;
  generate?: typeof generateOracleProbe;
  exec?: (probe: OracleProbe, solutionDir: string, signal?: AbortSignal) => Promise<{ verdict: ProbeVerdict; output: string }>;
  signal?: AbortSignal;
}

const NO_RETRY: SpecProbeGateResult = { nudge: "", shouldRetry: false };

/**
 * Decide whether to suppress this turn's terminal "done" by running a
 * spec-derived, implementation-blind acceptance probe against the op's edits.
 *
 * Contract (the caller enforces the entry gate):
 *   - Call only when terminalReason === "done" and the op edited source.
 *   - Generates the probe once per op (cached); a null probe or an INVALID run
 *     degrades to today's behavior (shouldRetry=false), NEVER a false nudge.
 *   - Records nothing into the outcome ledger — a fallible probe must never
 *     demote the label. Its only power is one capped retry nudge on a real miss.
 */
export async function runSpecProbeGate(op: Op, opts: SpecProbeOptions = {}): Promise<SpecProbeGateResult> {
  if (getSpecProbeRetries(op.id) >= MAX_RETRIES) return NO_RETRY;

  const raw = opts.editedPaths ?? opEditedSourcePaths(op.id);
  if (raw.length === 0) return NO_RETRY;
  const sessionId = getSessionForOp(op.id);
  const abs = probeTargets(raw.map((p) => resolveAgentPath(p, sessionId)));
  if (abs.length === 0) {
    logger.info(`op=${op.id} edited only UI components / bundler-loaded modules — no module a probe can load, gate not applicable`);
    return NO_RETRY;
  }
  const solutionDir = primaryEditDir(abs);
  if (!solutionDir) return NO_RETRY;
  // A throwaway helper written at the workspace root (a deletion task's
  // `_rm_build_cache.js`) is not a solution module, and the root is the user's
  // whole tree: a blind probe for it can only manufacture fixtures in the
  // user's files. Projects live in subdirectories; the root gets no probe.
  if (sameDir(solutionDir, opts.workspaceRoot ?? workspaceRoot())) {
    logger.debug(`op=${op.id} edited files sit at the workspace root, not in a project — no probe`);
    return NO_RETRY;
  }

  let probe: OracleProbe | null;
  if (PROBE_CACHE.has(op.id)) {
    probe = PROBE_CACHE.get(op.id) ?? null;
  } else {
    const generate = opts.generate ?? generateOracleProbe;
    probe = await generate({
      userRequest: opRequestText(op.id),
      fileList: abs.map((p) => basename(p)),
      apiSurface: extractApiSurface(abs),
      signal: opts.signal,
    });
    PROBE_CACHE.set(op.id, probe);
    if (!probe) {
      // Name the no-op: a silent null here made a whole benchmark arm
      // undiagnosable (opus 2026-07-02 — zero gate traces, cause unknowable).
      logger.info(`op=${op.id} probe generation returned null (classifier unavailable, abstained, or unparseable) — gate is a no-op for this op`);
    }
  }
  if (!probe) return NO_RETRY;

  const exec = opts.exec ?? ((p: OracleProbe, dir: string, signal?: AbortSignal) => runProbe(p, dir, op.id, signal));
  const run = await exec(probe, solutionDir, opts.signal);
  logger.info(`op=${op.id} ran ${probe.language} spec-probe in ${solutionDir} → ${run.verdict} (retry ${getSpecProbeRetries(op.id)})`);
  // Opt-in diagnostic: on a non-pass verdict, dump the probe the active model
  // authored + what it produced, so an INVALID can be traced to its cause (wrong
  // import/signature guess vs a real block) and a RED can be confirmed as a true
  // spec miss rather than a false-red. Off unless LAX_SPEC_PROBE_DEBUG is set.
  if (process.env.LAX_SPEC_PROBE_DEBUG && run.verdict !== "pass") {
    logger.info(`[probe-debug] op=${op.id} verdict=${run.verdict}\n--- probe ---\n${probe.script.slice(0, 900)}\n--- output ---\n${run.output.slice(0, 900)}`);
  }

  if (run.verdict === "invalid") {
    // The probe couldn't validly exercise the code (mis-guessed API, wouldn't
    // load). Discard it so it never nudges — and forget it, so we don't re-run
    // the same dud on the next done-claim. Logged at warn with the cause: a gate
    // that silently never works (every TS probe, before tsx) must show up.
    logger.warn(`op=${op.id} spec-probe INVALID, discarded: ${invalidCause(run.output)}`.slice(0, 300));
    PROBE_CACHE.set(op.id, null);
    return NO_RETRY;
  }
  if (run.verdict === "pass") return NO_RETRY;

  bumpSpecProbeRetries(op.id);
  return { nudge: formatProbeFailureForAgent(probe, run.output), shouldRetry: true };
}
