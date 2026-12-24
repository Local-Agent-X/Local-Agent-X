/**
 * Per-step LLM call: given a scenario step + a page snapshot, decide
 * what Playwright action to take. Keeps the LLM focused on *one* tiny
 * decision per call so the prompt stays small and the response stays
 * structured.
 *
 * Reuses the same provider routing as the judgment-hook (active chat
 * provider, same auth path). Like the judgment-hook, this is a
 * higher-order function over the LLM call so tests can stub it.
 *
 * Why not let Playwright auto-resolve via getByRole/getByText alone? It
 * works for happy paths ("click the Continue button") but fails on
 * ambiguous steps ("schedules an appointment for Biscuit, Friday 10am")
 * where the LLM has to map natural language to a concrete selector +
 * value. The planner threads that needle without delegating the whole
 * scenario to a freewheeling agent (which is what Day 3 explicitly does NOT).
 */

import { z } from "zod";
import { classifySchema } from "../../classifiers/schema-output.js";
import type { LlmCall } from "../chunk-review/judgment-hook.js";
import { SETUP_STEP_INDEX } from "./context-setup.js";
import { STORAGE_SELECTOR } from "./browser-storage.js";

const STEP_PLANNER_SYSTEM_PROMPT =
  `You are choosing the NEXT action a test driver takes for one scenario step, or saying the step is done. ` +
  `Follow the locator and action-choice rules in the user message exactly. ` +
  `Respond with ONE JSON line and nothing else — no prose, no code fences.`;

/** "done": every action the step names has been taken. A step can name
 *  several ("click Sign in, choose the account, then save"); the driver asks
 *  for one action at a time until the planner says done. */
export type StepAction = "click" | "fill" | "navigate" | "assert-text" | "set-storage" | "skip" | "done";

export interface StepActionPlan {
  action: StepAction;
  /** Playwright selector. For "navigate", null. For "assert-text", null. */
  selector?: string | null;
  /** For fill/navigate/assert-text — the value to type, URL, or text to assert. */
  value?: string | null;
  /** For fill: type exactly this many characters, `value` (or "a") repeated,
   *  instead of writing a long text out (driver.ts fillText). */
  valueLength?: number;
  /** When action="skip" — why. */
  reason?: string;
  /** Confidence the LLM expressed (0-1). Currently informational. */
  confidence?: number;
}

interface ChooseStepActionInput {
  stepText: string;
  snapshot: string;
  scenarioContext: string;
  stepNumber: number;
  /** The actions already taken for this step, each with what happened. */
  actionsTaken?: readonly string[];
  /** The scenario's earlier steps, each with the actions it took: they were
   *  taken on the page as it is now. */
  earlierSteps?: readonly string[];
  signal?: AbortSignal;
  /** What the step is taken on: the judge's browser (default) or an Android screen. */
  platform?: "web" | "android";
}

const STEP_PLANNER_TIMEOUT_MS = 10_000;

export function buildStepPlannerPrompt(input: ChooseStepActionInput): string {
  if (input.platform === "android") return buildAndroidStepPrompt(input);
  return (
    `You are choosing the NEXT Playwright action for one scenario step.\n\n` +
    `Scenario: ${input.scenarioContext}\n` +
    earlierLines(input.earlierSteps ?? []) +
    `Step ${input.stepNumber}: ${input.stepText}\n\n` +
    takenLines(input.actionsTaken ?? []) +
    `Current page snapshot:\n${input.snapshot}\n\n` +
    `A step can name several actions ("click Sign in, choose the account, then save"): take them one per call, ` +
    `in order. Pick the next one, or "done" once every action the step names has been taken. ` +
    `Return ONE JSON line, nothing else:\n` +
    `  {"action": "click" | "fill" | "navigate" | "assert-text" | ${input.stepNumber === SETUP_STEP_INDEX ? `"set-storage" | ` : ""}"skip" | "done",\n` +
    `   "selector": "<Playwright locator string, or null>",\n` +
    `   "value": "<text to fill OR url OR text to assert OR null>",\n` +
    `   "value_length": <for fill only: a number of characters to type, value repeated, when the step needs text of a given length; else omit>,\n` +
    `   "reason": "<one short phrase>",\n` +
    `   "confidence": 0.0..1.0}\n\n` +
    `Locator guidance: prefer semantic locators —\n` +
    `  - role+name: \`role=button[name=/Continue/i]\`\n` +
    `  - text:      \`text=Sign up with email\`\n` +
    `  - label:     \`label=Email\` (the field's visible label) or \`input[name="email"]\`\n` +
    `  - placeholder: \`placeholder=Your store name\`\n` +
    `  - several checks or actions in one step (the editor shows, and the footer reads X) are one call each\n` +
    `  - data-testid: \`[data-testid="signup-submit"]\`\n` +
    `Fall back to CSS only when nothing semantic fits.\n` +
    `A click's selector names ONE element: when several share a label (an "Add" or "Edit" on every row), use the ` +
    `one's full name or its link's exact target (\`a[href="…"]\`) from the snapshot. A selector that matches several is ` +
    `not clicked; the action comes back listing them.\n\n` +
    `Action choice rules:\n` +
    `  - if a step needs a field on another view, first click the visible tab or link that opens that view. Use the refreshed snapshot to find the field; never fill a hidden field or mark that navigation alone as done\n` +
    `  - click  → button, link, or option the step says to interact with\n` +
    `  - fill   → form field; value is what to type (use scenario context for values like "Maria Lopez")\n` +
    `  - fill with a length → a step that needs N characters (a limit, an overflow): value "a" and value_length N, never the text written out\n` +
    `  - navigate reloads the page, and what the earlier steps typed or chose there is lost: navigate only when the step ` +
    `says to open, reload or go to a page, or the app is not on screen. A step that types or presses on the page already ` +
    `open acts on it as it is\n` +
    `  - navigate → when the step says to load a URL or go to another page: a path the step names (like /demo/), a link's ` +
    `exact target from the snapshot (an app may route with #/...), or a page already visited this scenario. Prefer those to ` +
    `guessing a path; going back to a page already visited is always allowed\n` +
    `  - skip is never for a field or button the step names and the snapshot lists: fill or click it\n` +
    `  - assert-text → step is checking a UI condition (e.g. "Verifies the change saved")\n` +
    `  - assert-text with selector "${STORAGE_SELECTOR}" → the step looks at browser storage (localStorage, developer tools): ` +
    `value is the text it checks a key holds; the snapshot's browser-storage line shows what is there\n` +
    (input.stepNumber === SETUP_STEP_INDEX ? setStorageRule() : "") +
    `  - skip   → step describes thinking, decisions, or actions outside the browser (e.g. "Skips Stripe Connect (will set up tomorrow)")\n` +
    `  - done   → every action the step names has been taken (never as the first action of a step)\n\n` +
    `Be ruthlessly literal. If the step is ambiguous, prefer skip with reason over guessing.`
  );
}

/**
 * The planner's prompt for a native Android app (android-driver.ts carries the
 * action out): the screen is a numbered list of the elements uiautomator sees,
 * and a selector names one by its number, text, description or resource id.
 * The same actions as the browser's, so one step loop serves both.
 */
function buildAndroidStepPrompt(input: ChooseStepActionInput): string {
  return (
    `You are choosing the NEXT action on an Android phone screen for one scenario step.\n\n` +
    `Scenario: ${input.scenarioContext}\n` +
    `Step ${input.stepNumber}: ${input.stepText}\n\n` +
    takenLines(input.actionsTaken ?? []) +
    `Current screen:\n${input.snapshot}\n\n` +
    `A step can name several actions: take them one per call, in order. Pick the next one, or "done" once every ` +
    `action the step names has been taken. Return ONE JSON line, nothing else:\n` +
    `  {"action": "click" | "fill" | "navigate" | "assert-text" | "skip" | "done",\n` +
    `   "selector": "<the element, or null>",\n` +
    `   "value": "<text to type OR where to go OR text to check OR null>",\n` +
    `   "value_length": <for fill only: a number of characters to type, value repeated, when the step needs text of a given length; else omit>,\n` +
    `   "reason": "<one short phrase>",\n` +
    `   "confidence": 0.0..1.0}\n\n` +
    `Selectors name ONE element of the screen list: \`#7\` (its number in the list, always exact), \`text=Save\` ` +
    `(its exact text), \`desc=Add habit\` (its description), or \`id=habit_name\` (its resource id). One that ` +
    `matches several is not tapped; the action comes back listing them.\n\n` +
    `Action choice rules:\n` +
    `  - click  → tap a button, list row, tab, checkbox or switch the step names\n` +
    `  - fill   → a text field; value is what to type, and it replaces what the field holds\n` +
    `  - fill with a length → a step that needs N characters: value "a" and value_length N, never the text written out\n` +
    `  - navigate → value "back" (the system Back button), "scroll down" or "scroll up" (to bring more of a list ` +
    `into view when what the step names is not on the screen), "relaunch" (close the app and open it again, ` +
    `its data kept), or a deep link the step names\n` +
    `  - navigate also changes the phone itself when a step needs it: "advance 1 day" (or N minutes, hours, ` +
    `days: time passing, midnight going by), "date 2026-12-08 23:58" (the phone's local date and time), ` +
    `"timezone Asia/Tokyo" (the phone moving zones), "screen 360x640" (a smaller or larger phone, in dp). ` +
    `A step that waits for time to pass or for another day is one of these, never skip\n` +
    `  - stay inside the app under test: never open the home screen, another app or the phone's Settings; ` +
    `the controls above are how the phone's clock, zone, size and restarts are changed\n` +
    `  - skip is never for a field or button the step names and the screen lists: fill or tap it\n` +
    `  - assert-text → the step checks something on screen; value is the text that shows it\n` +
    `  - skip   → the step describes thinking, decisions, or something outside the phone\n` +
    `  - done   → every action the step names has been taken (never as the first action of a step)\n\n` +
    `Be ruthlessly literal. If the step is ambiguous, prefer skip with reason over guessing.`
  );
}

/** The setup's way to put saved data in place that no screen of the app makes
 *  (browser-storage.ts): offered before step 1 only. */
function setStorageRule(): string {
  return `  - set-storage → the starting state says what the browser has saved (a localStorage key and its text): selector is ` +
    `the key, value the exact text, copied character for character; the page reloads, so the app loads with it\n`;
}

/** The earlier steps, as the planner reads them: a step that sees only its
 *  own text read "Enter 3 as the number of people" as the scenario's start,
 *  navigated first, and wiped the bill total the step before had typed; an
 *  app that worked failed (hybrid-build eval, 2026-12-14). */
function earlierLines(earlier: readonly string[]): string {
  if (earlier.length === 0) return `\n`;
  return `Earlier steps of this scenario, already taken on the page as it is now:\n${earlier.map((e) => `  ${e}`).join("\n")}\n\n`;
}

function takenLines(taken: readonly string[]): string {
  if (taken.length === 0) return `No action has been taken for this step yet.\n\n`;
  return `Actions already taken for this step, in order:\n${taken.map((t, i) => `  ${i + 1}. ${t}`).join("\n")}\n\n`;
}

const STEP_PLANNER_SHAPE_HINT =
  `{"action": "click", "selector": "role=button[name=/Continue/i]", "value": null, "reason": "...", "confidence": 0.9}`;

export const stepActionPlanSchema = z
  .object({
    action: z.enum(["click", "fill", "navigate", "assert-text", "set-storage", "skip", "done"]),
  })
  .passthrough()
  .transform((parsed): StepActionPlan => {
    const rec = parsed as Record<string, unknown>;
    return {
      action: parsed.action,
      selector: typeof rec.selector === "string" ? rec.selector : null,
      value: typeof rec.value === "string" ? rec.value : null,
      ...(typeof rec.value_length === "number" && Number.isInteger(rec.value_length) && rec.value_length >= 0 ? { valueLength: rec.value_length } : {}),
      reason: typeof rec.reason === "string" ? rec.reason : "",
      confidence: typeof rec.confidence === "number" ? rec.confidence : undefined,
    };
  });

export function parseStepPlannerResponse(raw: string): StepActionPlan | null {
  const m = raw.trim().match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const result = stepActionPlanSchema.safeParse(obj);
  return result.success ? result.data : null;
}

let injectedLlmCall: LlmCall | null = null;
export function _setStepPlannerLlmCallForTests(fn: LlmCall | null): void { injectedLlmCall = fn; }

export async function chooseStepAction(input: ChooseStepActionInput): Promise<StepActionPlan> {
  const prompt = buildStepPlannerPrompt(input);

  if (injectedLlmCall) {
    const SENTINEL = Symbol("step-planner-timeout");
    const wallclock = new Promise<typeof SENTINEL>((r) => setTimeout(() => r(SENTINEL), STEP_PLANNER_TIMEOUT_MS));
    const raced = await Promise.race([injectedLlmCall(prompt).catch(() => ""), wallclock]);
    if (raced === SENTINEL) throw new Error("step planner timeout");
    const plan = parseStepPlannerResponse(String(raced || ""));
    if (!plan) throw new Error("step planner returned unparseable response");
    return plan;
  }

  const plan = await classifySchema<StepActionPlan>({
    category: "scenario-step-planner",
    role: "review",
    systemPrompt: STEP_PLANNER_SYSTEM_PROMPT,
    userPrompt: prompt,
    schema: stepActionPlanSchema,
    shapeHint: STEP_PLANNER_SHAPE_HINT,
    timeoutMs: STEP_PLANNER_TIMEOUT_MS,
    buildJudgment: true,
    signal: input.signal,
    maxResponseChars: 2000,
  });
  if (!plan) throw new Error("step planner returned unparseable response");
  return plan;
}
