/**
 * LLM advisor — the "orchestrator-as-agent" decision layer.
 *
 * Lives ABOVE the mechanical gates and the scenario scorer. When the
 * loop hits a situation where multiple recoveries are plausible — a
 * scenario failed, a worker push-backed, three halts share a gate — the
 * loop consults the advisor with the full context (failures, spec,
 * constitution, recent history) and the advisor returns ONE structured
 * recommendation: try-fix-worker | amend-spec-additively | halt.
 *
 * Why an advisor instead of expanding the mechanical gates? Mechanical
 * gates handle deterministic cases (test failures, weakened spec).
 * Recovery decisions for fuzzy cases ("the booking page fails because
 * the date format is wrong AND the spec doesn't actually pin a format")
 * require judgment over a body of text. That's an LLM call.
 *
 * Spec-safety contract: the advisor CAN recommend "amend-spec-additively"
 * with a concrete additive constraint text. The existing additive-diff
 * gate is the backstop — if the advisor's amendment weakens spec, the
 * gate halts. Defense in depth.
 *
 * Failure mode: any error (no provider, timeout, unparseable response)
 * returns null → caller falls back to the existing deterministic path
 * (one fix-worker attempt, then halt). Never blocks the build.
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { classifySchema } from "../../classifiers/schema-output.js";
import type { ParsedChunk } from "../plan-parser.js";
import type { ScoreReport } from "../scenario-scorer/types.js";
import type { LlmCall } from "../chunk-review/judgment-hook.js";

const ADVISOR_TIMEOUT_MS = 18_000;

const ADVISOR_SYSTEM_PROMPT =
  `You are advising a build orchestrator on a recovery decision. ` +
  `Follow the rules and options in the user message exactly. ` +
  `Respond with ONE JSON line and nothing else — no prose, no code fences.`;

export type AdvisorAction =
  | "try-fix-worker"
  | "amend-spec-additively"
  | "retry-as-is"
  | "retry-with-hint"
  | "halt";

export interface AdvisorRecommendation {
  action: AdvisorAction;
  /** Extra context the loop should pass to the fix-worker when action === try-fix-worker. */
  fixWorkerHint?: string;
  /** Additive constraint text when action === amend-spec-additively. */
  specAddition?: string;
  /** Sharpened retry instruction when action === retry-with-hint. */
  retryHint?: string;
  /** One-sentence reasoning, surfaced to the user. */
  reasoning: string;
  /** Halt explanation when action === halt. */
  haltReason?: string;
}

export interface PhaseGateFailureSituation {
  kind: "phase-gate-scenario-failure";
  chunk: ParsedChunk;
  failedReports: ScoreReport[];
  passedReports: ScoreReport[];
  projectDir: string;
  /** Whether this is the first or second attempt at recovery for this gate. */
  attemptNumber: 1 | 2;
}

/**
 * Chunk-review wants to push the chunk back to a fresh worker. Advisor
 * decides whether to retry as-is, retry with a sharper hint, amend
 * spec, or halt. Replaces the "retry once mechanically then halt"
 * default with judgment over the worker's own report.
 */
export interface ChunkReviewPushBackSituation {
  kind: "chunk-review-push-back";
  chunk: ParsedChunk;
  /** Verbatim text of the chunk-review's reasoning for the push-back. */
  reviewReason: string;
  /** The worker's report body — often contains the real root cause signal. */
  workerReport: string;
  projectDir: string;
}

/**
 * Failure-recovery's systemic-issue detector fired (3 same-gate halts).
 * Advisor reads the history + spec and returns a focused diagnostic
 * for the user. Action is informational (halt with rich reasoning).
 */
export interface SystemicHaltPatternSituation {
  kind: "systemic-halt-pattern";
  /** The gate name that keeps firing. */
  gate: string;
  /** Last 3 halt records, oldest first. */
  recentHalts: Array<{ chunk: number; gate: string; reason: string; at: string }>;
  projectDir: string;
}

export type AdvisorSituation =
  | PhaseGateFailureSituation
  | ChunkReviewPushBackSituation
  | SystemicHaltPatternSituation;

export interface AdvisorOptions {
  llmCall?: LlmCall;
  signal?: AbortSignal;
}

/**
 * Ask the advisor what to do. Returns null on any failure — caller is
 * responsible for the fall-back path.
 */
export async function consultAdvisor(situation: AdvisorSituation, opts: AdvisorOptions = {}): Promise<AdvisorRecommendation | null> {
  const prompt = buildAdvisorPrompt(situation);

  // Test injection path — preserves the LlmCall stub seam used by auto-build-advisor.test.ts.
  if (opts.llmCall) {
    let raw: string;
    try {
      raw = await callWithTimeout(opts.llmCall, prompt, opts.signal, ADVISOR_TIMEOUT_MS);
    } catch {
      return null;
    }
    return parseAdvisorResponse(raw);
  }

  return classifySchema<AdvisorRecommendation>({
    category: "auto-build-advisor",
    role: "review",
    systemPrompt: ADVISOR_SYSTEM_PROMPT,
    userPrompt: prompt,
    schema: advisorResponseSchema,
    shapeHint: ADVISOR_SHAPE_HINT,
    timeoutMs: ADVISOR_TIMEOUT_MS,
    buildJudgment: true,
    maxResponseChars: 4000,
    signal: opts.signal,
  });
}

// ── prompt construction ────────────────────────────────────────────────────

export function buildAdvisorPrompt(situation: AdvisorSituation): string {
  switch (situation.kind) {
    case "phase-gate-scenario-failure":
      return buildPhaseGatePrompt(situation);
    case "chunk-review-push-back":
      return buildPushBackPrompt(situation);
    case "systemic-halt-pattern":
      return buildSystemicHaltPrompt(situation);
  }
}

function buildPhaseGatePrompt(situation: PhaseGateFailureSituation): string {
  const constitution = readConstitution(situation.projectDir);
  const failureBlock = situation.failedReports.map(r =>
    `- ${r.scenarioTitle} — score ${r.score}/10\n  reasoning: ${r.reasoning}\n  failed criteria: ${r.failedCriteria.join("; ") || "(none enumerated)"}`,
  ).join("\n");
  const passingBlock = situation.passedReports.map(r => `- ${r.scenarioTitle} (${r.score}/10)`).join("\n") || "(none)";

  return (
    `You are advising a build orchestrator on how to recover from scenario-test failures at a ` +
    `phase-verification gate. The build paused; your job is to pick ONE recovery action.\n\n` +
    `## Situation\n\n` +
    `Chunk that closed the phase: chunk ${situation.chunk.number} — ${situation.chunk.title}\n` +
    `Phase: ${situation.chunk.phase}\n` +
    `Recovery attempt: ${situation.attemptNumber}\n\n` +
    `## Failing scenarios\n\n${failureBlock}\n\n` +
    `## Passing scenarios (do not regress these)\n\n${passingBlock}\n\n` +
    `## Project constitution (load-bearing rules)\n\n${constitution || "(no constitution file found)"}\n\n` +
    `## Recovery options\n\n` +
    `- **try-fix-worker** — spawn a fix-worker subprocess with the failure details. Pick this when ` +
    `the failure is clearly a code bug (selector wrong, format off, missing route) and the spec is ` +
    `correct. Provide a one-paragraph fixWorkerHint focusing the worker on the specific gap.\n` +
    `- **amend-spec-additively** — the spec is missing a constraint that, if encoded, would catch ` +
    `this class of failure. Provide a specAddition that ADDS a constraint without weakening any ` +
    `existing rule. The additive-diff gate will reject non-additive edits.\n` +
    `- **halt** — only when EVERY way forward needs something only the user has (see below), or ` +
    `attempt 2 already failed with no different fix path. Provide a haltReason naming exactly what ` +
    `the user must supply.\n\n` +
    RESOLVE_DONT_STOP +
    `## Hard rules\n\n` +
    `1. You CANNOT weaken the constitution to make a scenario pass.\n` +
    `2. You CANNOT propose deleting or relaxing existing spec constraints.\n` +
    `3. On attempt 2, prefer halt unless you have HIGH confidence a different fix path works.\n\n` +
    `Reply with ONE JSON line, nothing else:\n` +
    `{"action": "try-fix-worker" | "amend-spec-additively" | "halt",\n` +
    ` "reasoning": "<one sentence>",\n` +
    ` "fixWorkerHint": "<one paragraph when try-fix-worker, else empty>",\n` +
    ` "specAddition": "<additive constraint text when amend-spec-additively, else empty>",\n` +
    ` "haltReason": "<halt context when halt, else empty>"}`
  );
}

/**
 * The build runs unattended: a halt sets the chunk, and every chunk that waits
 * on it, aside until a person comes back. label-check's chunk 3 worker found
 * two of its done-when lines contradicting each other (three supplements had
 * to be both "unmatched, so listed" and "listed nowhere") and offered two
 * fixes, one that follows the spec's own rule and one that needs a person to
 * curate NIH sources. The advisor called it a design decision and halted, and
 * the build stopped with three chunks waiting (2026-11-23). A contradiction the
 * spec's own rules settle is the orchestrator's to settle, on the record.
 */
export const RESOLVE_DONT_STOP =
  `## Resolve, don't stop\n\n` +
  `The build runs unattended. A halt sets this chunk, and every chunk that depends on it, aside ` +
  `until a person returns, so halting is the last resort.\n\n` +
  `- When a report shows a contradiction or a choice between options (a worker's SPEC_GAPS or ` +
  `STATUS=partial, a scenario that fails because two spec lines disagree), resolve it yourself by precedence: the constitution first, then the spec's general rules (a rule ` +
  `the done-when states, the product or architecture docs), then a specific example or test line. ` +
  `The more specific line is the one that was written wrong.\n` +
  `- An option that needs invented facts (sources, citations, data values, prices, legal text) or a ` +
  `person to curate something loses to one that follows the existing rules. Never invent such facts.\n` +
  `- Choose amend-spec-additively. The specAddition starts with "Decided during the build:" and says ` +
  `what conflicted, which rule wins and why, and exactly what the conflicting lines now expect, so the ` +
  `worker can finish and the user can see and reverse the call later.\n` +
  `- Halt only when every way forward needs something only the user has: a credential or account, ` +
  `money, a fact only a person can supply with no rule-following alternative, or a choice the spec, ` +
  `constitution and product docs give no basis for and that would be costly to undo.\n\n`;

function buildPushBackPrompt(situation: ChunkReviewPushBackSituation): string {
  const constitution = readConstitution(situation.projectDir);
  return (
    `You are advising a build orchestrator on how to handle a chunk-review push_back. ` +
    `A worker shipped a chunk; the review pass rejected the result and wants the chunk ` +
    `retried. Pick the right retry strategy.\n\n` +
    `## Chunk\n\nchunk ${situation.chunk.number} — ${situation.chunk.title}\n` +
    `class: ${situation.chunk.klass}\nslice: ${situation.chunk.slice}\n` +
    `done-when: ${situation.chunk.doneWhen}\n\n` +
    `## Review's push-back reason\n\n${situation.reviewReason}\n\n` +
    `## Worker's report\n\n${situation.workerReport.slice(0, 4000)}\n\n` +
    `## Project constitution\n\n${constitution || "(no constitution file)"}\n\n` +
    `## Options\n\n` +
    `- **retry-as-is** — fire the same prompt again; failure was likely transient (test flake, ` +
    `network, race). Use sparingly — usually the worker already saw the issue.\n` +
    `- **retry-with-hint** — re-fire the chunk with a sharpened retryHint that focuses the worker ` +
    `on the specific gap. Use when the worker's report shows it misunderstood scope or missed a ` +
    `done-when criterion.\n` +
    `- **amend-spec-additively** — the spec was ambiguous, or two of its lines contradict each other, ` +
    `in a way that caused the failure. Provide a specAddition that settles it. Then the worker re-runs ` +
    `with the clearer spec. Never use it to turn what a reviewer found into a new requirement: a break ` +
    `of a line the spec already has is fixed with retry-with-hint, and the spec, not a review, says ` +
    `what done is.\n` +
    `- **halt** — only when EVERY way forward needs something only the user has (see below). ` +
    `Halt with haltReason naming exactly what the user must supply.\n\n` +
    RESOLVE_DONT_STOP +
    `Hard rules: same as the phase-gate situation — no spec weakening, no test bypassing.\n\n` +
    `Reply with ONE JSON line, nothing else:\n` +
    `{"action": "retry-as-is" | "retry-with-hint" | "amend-spec-additively" | "halt",\n` +
    ` "reasoning": "<one sentence>",\n` +
    ` "retryHint": "<focused retry instruction when retry-with-hint, else empty>",\n` +
    ` "specAddition": "<additive constraint when amend-spec-additively, else empty>",\n` +
    ` "haltReason": "<halt context when halt, else empty>"}`
  );
}

function buildSystemicHaltPrompt(situation: SystemicHaltPatternSituation): string {
  const constitution = readConstitution(situation.projectDir);
  const haltLines = situation.recentHalts.map((h, i) =>
    `  ${i + 1}. chunk ${h.chunk} @ ${h.at} — gate=${h.gate}\n     reason: ${h.reason}`,
  ).join("\n");

  return (
    `You are diagnosing a SYSTEMIC build problem. The loop hit 3 consecutive halts that ALL ` +
    `tripped the same gate ("${situation.gate}"). The user is paused; your job is to give them ` +
    `a focused investigation prompt — what to look at, what the likely root cause is, what to ` +
    `try next. This is informational; the action is always "halt" with a rich haltReason.\n\n` +
    `## Recent halts (oldest first)\n\n${haltLines}\n\n` +
    `## Project constitution\n\n${constitution || "(no constitution file)"}\n\n` +
    `## What to produce\n\n` +
    `A 3-5 sentence diagnostic. Include:\n` +
    `  - Most likely root cause of the recurring gate failure (specific to "${situation.gate}").\n` +
    `  - One concrete thing the user should inspect first (a file path, a spec section, a class ` +
    `of test, an external dependency).\n` +
    `  - What kind of fix would unblock the gate without violating spec/constitution.\n\n` +
    `Reply with ONE JSON line, nothing else:\n` +
    `{"action": "halt",\n` +
    ` "reasoning": "<one sentence summary of the diagnostic>",\n` +
    ` "haltReason": "<the full 3-5 sentence diagnostic surfaced to the user>"}`
  );
}

const VALID_ACTIONS = [
  "try-fix-worker", "amend-spec-additively", "retry-as-is", "retry-with-hint", "halt",
] as const;

const ADVISOR_SHAPE_HINT =
  `{"action": "try-fix-worker" | "amend-spec-additively" | "retry-as-is" | "retry-with-hint" | "halt", ` +
  `"reasoning": "...", "fixWorkerHint": "", "specAddition": "", "retryHint": "", "haltReason": ""}`;

export const advisorResponseSchema = z
  .object({
    action: z.enum(VALID_ACTIONS),
  })
  .passthrough()
  .superRefine((parsed, ctx) => {
    const rec = parsed as Record<string, unknown>;
    if (!String(rec.reasoning || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reasoning"], message: "reasoning is required" });
    }
    if (parsed.action === "amend-spec-additively" && !String(rec.specAddition || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["specAddition"], message: "specAddition is required for amend-spec-additively" });
    }
    if (parsed.action === "retry-with-hint" && !String(rec.retryHint || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["retryHint"], message: "retryHint is required for retry-with-hint" });
    }
  })
  .transform((parsed): AdvisorRecommendation => {
    const rec = parsed as Record<string, unknown>;
    const reasoning = String(rec.reasoning || "").trim();
    switch (parsed.action) {
      case "try-fix-worker":
        return { action: parsed.action, reasoning, fixWorkerHint: String(rec.fixWorkerHint || "").trim() };
      case "amend-spec-additively":
        return { action: parsed.action, reasoning, specAddition: String(rec.specAddition || "").trim() };
      case "retry-with-hint":
        return { action: parsed.action, reasoning, retryHint: String(rec.retryHint || "").trim() };
      case "retry-as-is":
        return { action: parsed.action, reasoning };
      case "halt":
        return { action: "halt", reasoning, haltReason: String(rec.haltReason || reasoning) };
    }
  });

export function parseAdvisorResponse(raw: string): AdvisorRecommendation | null {
  const m = raw.trim().match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const result = advisorResponseSchema.safeParse(obj);
  return result.success ? result.data : null;
}

// ── helpers ───────────────────────────────────────────────────────────────

function readConstitution(projectDir: string): string {
  for (const rel of ["spec/constitution.md", "spec/CONSTITUTION.md", "CONSTITUTION.md"]) {
    const p = join(projectDir, rel);
    if (!existsSync(p)) continue;
    try {
      return readFileSync(p, "utf-8").slice(0, 6000);
    } catch { /* try next */ }
  }
  return "";
}

async function callWithTimeout(fn: LlmCall, prompt: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  const SENTINEL = Symbol("advisor-timeout");
  const wallclock = new Promise<typeof SENTINEL>((r) => setTimeout(() => r(SENTINEL), timeoutMs));
  const call = fn(prompt, signal).catch(() => "");
  const winner = await Promise.race([call, wallclock]);
  if (winner === SENTINEL) throw new Error("advisor timeout");
  return String(winner || "");
}
