/**
 * Final-scoring LLM call: given a scenario + the driver's trace, return
 * a 0-10 satisfaction score with criteria-by-criteria reasoning.
 *
 * Distinct from the step-planner — the planner makes per-step driving
 * decisions, the judge makes ONE overall scoring call at the end. Reads
 * the scenario's "Pass criteria" as the rubric. The score isn't just
 * pass/fail because we want the option to auto-fix on near-misses
 * (score 5-6) and halt only on real misses (<5).
 *
 * Scoring rubric (encoded in the prompt):
 *   10: every step executed cleanly + every pass criterion met + no console/network errors
 *    8: every pass criterion met but some console errors or one warning-class step
 *    7: most criteria met; one minor failure that doesn't break the user flow
 *    5: half the criteria met; obvious bugs blocking the flow
 *    3: scenario can't complete; major UI/backend failure
 *    0: app didn't load or errored before step 1
 */

import { z } from "zod";
import { SETUP_STEP_INDEX, stepName } from "./context-setup.js";
import { classifyWithLLM } from "../../classifiers/classify-with-llm.js";
import { dispatch, type DispatchOptions } from "../../llm-dispatch.js";
import type { ParsedScenario, ScoreStep } from "./types.js";
import type { LlmCall } from "../chunk-review/judgment-hook.js";

const JUDGE_SYSTEM_PROMPT =
  `You are scoring a user-flow scenario against a built app. ` +
  `Follow the rubric in the user message exactly. ` +
  `Respond with ONE JSON line and nothing else — no prose, no code fences.`;

export interface JudgeInput {
  scenario: ParsedScenario;
  steps: ScoreStep[];
  finalUrl: string;
  /** Screenshots of the pages, in order, each with the step it was taken
   *  after ("final" for the last page). The judge reads the scenario's visual
   *  criteria (colours, shapes, layout) from them. */
  screenshots?: Array<{ after: string; base64: string }>;
}

export interface JudgeResult {
  score: number;
  metCriteria: string[];
  failedCriteria: string[];
  reasoning: string;
}

const JUDGE_TIMEOUT_MS = 20_000;

export function buildJudgePrompt(input: JudgeInput): string {
  const stepsBlock = input.steps.map(s =>
    `  [${s.index}] ${s.status.toUpperCase()}: ${s.text}\n` +
    `      action: ${s.action}\n` +
    `      outcome: ${s.outcome}\n` +
    (s.pageAfter ? `      page_after: ${s.pageAfter}\n` : "") +
    (s.storageAfter ? `      storage_after: ${s.storageAfter}\n` : "") +
    (s.consoleErrors.length ? `      console_errors: ${s.consoleErrors.slice(0, 3).join(" | ")}\n` : "") +
    (s.networkFailures.length ? `      network_failures: ${s.networkFailures.slice(0, 3).join(" | ")}\n` : ""),
  ).join("\n");

  return (
    `You are scoring a user-flow scenario against a built app. The driver has already executed ` +
    `each step; your job is to decide how well the app supports the scenario, 0-10.\n\n` +
    `## Scenario\n\n` +
    `Title: ${input.scenario.title}\n` +
    `Persona: ${input.scenario.persona}\n` +
    (input.scenario.context ? `Starting state: ${input.scenario.context}\n` : "") + `\n` +
    `Steps the persona walked through:\n${input.scenario.steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}\n\n` +
    `Pass criteria:\n${input.scenario.passCriteria || "(none stated)"}\n\n` +
    `## Driver trace\n\n` +
    `Final URL: ${input.finalUrl}\n\n` +
    `Step-by-step:\n${stepsBlock}\n\n` +
    (input.steps.some((s) => s.index === SETUP_STEP_INDEX)
      ? `Step [0] is the driver's setup, not the persona's: the app opens with nothing saved, and the driver made it match ` +
        `the starting state before step 1, through the app or by writing what the browser has saved. Score the criteria on the numbered steps; a failed setup means ` +
        `the app could not reach the starting state.\n\n`
      : "") +
    (input.screenshots?.length
      ? `${input.screenshots.length} screenshot(s) are attached, in this order: ${input.screenshots.map((s) => s.after === "final" ? "the final page" : `after ${stepName(Number(s.after))}`).join(", ")}. ` +
        `Judge the criteria about how it looks (colours, shapes, sizes, layout) from them.\n\n`
      : "") +
    `page_after is the page's visible text once that step was done (lines joined with " | "). Judge each pass ` +
    `criterion from what the pages showed: a criterion is met when a page_after shows it, whether or not the ` +
    `driver ran a separate check for it, and unverified only when no step's page shows it either way. ` +
    `storage_after is the browser's localStorage once that step was done ("key = value | …"): judge criteria about ` +
    `what is saved from it.\n\n` +
    `## Score rubric (be honest, not generous)\n\n` +
    `  10 — every step ran cleanly, every pass criterion met, zero console/network errors\n` +
    `   8 — every pass criterion met but some console errors or one warning-class step\n` +
    `   7 — most criteria met; one minor failure that doesn't break the user flow\n` +
    `   5 — half the criteria met; obvious bugs blocking the flow\n` +
    `   3 — scenario can't complete; major UI/backend failure\n` +
    `   0 — app didn't load or errored before step 1\n\n` +
    `Return ONE JSON line, nothing else:\n` +
    `{"score": <0-10 integer>,\n` +
    ` "met_criteria": ["<each pass criterion the flow met, verbatim or paraphrased>"],\n` +
    ` "failed_criteria": ["<each pass criterion the flow failed, verbatim or paraphrased>"],\n` +
    ` "reasoning": "<2-3 sentence explanation of why this score, citing specific steps and observations>"}`
  );
}

/** camelCase first, snake_case drift second — same precedence as the legacy hand parser. */
function criteriaList(camel: unknown, snake: unknown): string[] {
  if (Array.isArray(camel)) return camel.map(String);
  if (Array.isArray(snake)) return snake.map(String);
  return [];
}

export const judgeResponseSchema = z
  .object({
    score: z.coerce.number().refine(
      (n) => Number.isFinite(n) && n >= 0 && n <= 10,
      "score must be a finite number between 0 and 10",
    ),
  })
  .passthrough()
  .transform((parsed): JudgeResult => {
    const rec = parsed as Record<string, unknown>;
    return {
      score: Math.round(parsed.score),
      metCriteria: criteriaList(rec.metCriteria, rec.met_criteria),
      failedCriteria: criteriaList(rec.failedCriteria, rec.failed_criteria),
      reasoning: typeof rec.reasoning === "string" ? rec.reasoning : "",
    };
  });

export function parseJudgeResponse(raw: string): JudgeResult | null {
  const m = raw.trim().match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const result = judgeResponseSchema.safeParse(obj);
  return result.success ? result.data : null;
}

let injectedLlmCall: LlmCall | null = null;
export function _setLlmCallForTests(fn: LlmCall | null): void { injectedLlmCall = fn; }
let injectedVisionDispatch: ((opts: DispatchOptions) => Promise<string | null>) | null = null;
export function _setVisionDispatchForTests(fn: ((opts: DispatchOptions) => Promise<string | null>) | null): void { injectedVisionDispatch = fn; }

export async function judgeScenario(input: JudgeInput, signal?: AbortSignal): Promise<JudgeResult> {
  signal?.throwIfAborted();
  // With screenshots: the image-carrying dispatch (the app check's vision
  // judge uses it), one shot, parsed as strictly as the text path. A provider
  // that cannot carry images answers null, and the judge scores from text.
  // The screenshots were taken and never sent: a look-and-feel scenario of
  // an app that matched its design scored 6/10 on criteria a text-only judge
  // cannot see (Shop Helper, 2026-11-29).
  if (!injectedLlmCall && input.screenshots?.length) {
    const vision = (injectedVisionDispatch ?? dispatch)({
      prompt: `${JUDGE_SYSTEM_PROMPT}\n\n---\n\n${buildJudgePrompt(input)}`,
      provider: "auto",
      images: input.screenshots.map((s) => s.base64),
      temperature: 0,
      maxTokens: 1500,
      timeoutMs: JUDGE_TIMEOUT_MS * 3,
    });
    // Vision dispatch has its own request timeout but no caller signal.
    // Don't hold the scenario's deadline open waiting for its late reply.
    let abort: (() => void) | undefined;
    const raw = await (signal ? Promise.race([vision, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]).finally(() => { if (abort) signal.removeEventListener("abort", abort); }) : vision);
    if (typeof raw === "string" && raw) {
      const seen = parseJudgeResponse(raw);
      if (!seen) throw new Error("judge returned unparseable response");
      return seen;
    }
  }
  const prompt = buildJudgePrompt({ ...input, screenshots: undefined });
  signal?.throwIfAborted();

  // Test injection path — keeps deterministic stubs working without a real provider.
  if (injectedLlmCall) {
    const SENTINEL = Symbol("judge-timeout");
    const wallclock = new Promise<typeof SENTINEL>((r) => setTimeout(() => r(SENTINEL), JUDGE_TIMEOUT_MS));
    const raced = await Promise.race([injectedLlmCall(prompt, signal).catch(() => ""), wallclock]);
    if (raced === SENTINEL) throw new Error("judge timeout");
    const result = parseJudgeResponse(String(raced || ""));
    if (!result) throw new Error("judge returned unparseable response");
    return result;
  }

  // ONE shot, validated locally by the zod-backed parseJudgeResponse —
  // deliberately NOT classifySchema. Its self-correction retry would tell
  // the judge "score must be 0-10", inviting a clamped re-reply that could
  // PASS a scenario the legacy parser always failed — a one-directional
  // softening of the eval gate. Eval integrity: the FIRST invalid reply
  // (wrong shape, out-of-range, unparseable) must THROW, never silently
  // become a score.
  const result = await classifyWithLLM<JudgeResult>({
    category: "scenario-judge",
    role: "review",
    systemPrompt: JUDGE_SYSTEM_PROMPT,
    userPrompt: prompt,
    parse: parseJudgeResponse,
    timeoutMs: JUDGE_TIMEOUT_MS,
    buildJudgment: true,
    maxResponseChars: 4000,
    signal,
  });
  if (!result) throw new Error("judge returned unparseable response");
  return result;
}
