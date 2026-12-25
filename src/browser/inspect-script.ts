/**
 * The browser tool's `evaluate`: a script the model wrote, run so that it can
 * read the page and change nothing. Chromium itself holds the rule. V8 runs the
 * script with `throwOnSideEffect` and stops it at the first operation that is
 * not known to be free of side effects, however the script spells it: a click,
 * a form submit, a write to a field, a navigation, a request. The script cannot
 * catch that, so a refused one has done nothing.
 *
 * One way round it is closed here. An async function that returns an object
 * with a `then` method has that method run as a promise job, after V8 has
 * stopped checking. No other construct a checked script may use queues a job,
 * and an async function needs the word `async` in the source: code made from a
 * string (eval, Function) is itself refused, and the keyword cannot be escaped.
 *
 * V8 also refuses some plain reads it has not marked as free of side effects;
 * the refusal names what to use in their place.
 *
 * Fixed scripts of our own (layout_report, images) run through
 * `BrowserBackend.evaluate`, which has no such rule.
 */
import type { Page } from "playwright";
import type { InspectionReply } from "../desktop-contract/browser-bridge.js";
import type { BrowserEngine } from "./launcher.js";
import { evaluateOutput, evaluateScript, withinEvalTimeout } from "./page-ops.js";

/** How long a script may compute before Chromium ends it; under the bridge's
 *  own exec timeout, so the script fails and the view stays usable. */
export const INSPECT_COMPUTE_MS = 8_000;

const READ_ONLY =
  "evaluate is inspection-only and cannot click, type, focus, remove, or mutate page controls. Use snapshot/observe, then click/fill/select with a fresh ref.";

const REFUSED_BY_ENGINE =
  `${READ_ONLY} The browser stopped this script at a step that could change something; nothing on the page changed. ` +
  "If it only reads, write that step another way: querySelector('#id') for getElementById; [...document.querySelectorAll(css)].includes(el) for matches; a parentElement loop for closest; " +
  "getComputedStyle(el).color or ['background-color'] for getPropertyValue; ({x: r.x, y: r.y, width: r.width, height: r.height}) for a whole getBoundingClientRect(); " +
  "const, let and arrow functions for var and function at the top level. No fetch, promises or timers.";

const NO_ASYNC =
  `${READ_ONLY} An async function is not allowed in it: nothing an inspection reads has to be waited for. Write the same script without async and await.`;

/** `async` where it can start a function: not a property (`script.async`, one
 *  dot; three are a spread), nor before what cannot follow the keyword, such as
 *  the bracket of `script[async]` or the script's end. */
const ASYNC_FUNCTION = /(?<!(?<!\.)\.)\basync\b(?!\s*$|[\]),;:.=!|&?}])/;

/** The script was refused because it could change the page. */
export class InspectionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InspectionRefused";
  }
}

/** Runs one expression with side effects refused and hands back Chromium's reply. */
export type RunInspection = (expression: string) => Promise<InspectionReply>;

/**
 * Run the model's script through `run` and return its value as text. The value
 * is the last statement's, as in a browser console; a top-level `return` works
 * too. The script runs in a block of its own, so its const and let are not the
 * page's globals (which would be a side effect).
 */
export async function inspectScript(script: string, run: RunInspection): Promise<string> {
  if (ASYNC_FUNCTION.test(script)) throw new InspectionRefused(NO_ASYNC);
  let reply = await inspected(run, `{${script}\n}`);
  if (/Illegal return/.test(thrownBy(reply))) reply = await inspected(run, `(function () {${script}\n})()`);
  const thrown = thrownBy(reply);
  if (thrown.startsWith("EvalError: Possible side-effect")) throw new InspectionRefused(REFUSED_BY_ENGINE);
  if (thrown) throw new Error(`the script threw: ${thrown.split("\n")[0].slice(0, 500)}`);
  return evaluateOutput(reply.result?.unserializableValue ?? reply.result?.value);
}

function thrownBy(reply: InspectionReply): string {
  const details = reply.exceptionDetails;
  if (!details) return "";
  return details.exception?.description ?? String(details.exception?.value ?? details.text ?? "an error");
}

async function inspected(run: RunInspection, expression: string): Promise<InspectionReply> {
  try {
    return await run(expression);
  } catch (e) {
    const message = (e as Error).message;
    if (/Execution was terminated/.test(message)) throw new Error(`the script ran longer than ${INSPECT_COMPUTE_MS} ms and was stopped`);
    if (/reference chain is too long|returned by value/.test(message)) throw new Error("the script's value cannot be returned: return text, numbers or plain objects, not a page element or the window");
    throw e;
  }
}

/** Inspection over Playwright: external Chrome, by a CDP session that only
 *  evaluates. Firefox and WebKit have no such check, so there the script is
 *  judged by its spelling, as it always was. */
export async function inspectOnPage(page: Page, engine: BrowserEngine, script: string): Promise<string> {
  if (engine !== "chromium") {
    const reason = evaluateMutationReason(script);
    if (reason) throw new InspectionRefused(reason);
    return evaluateScript(page, script);
  }
  return withinEvalTimeout((async () => {
    const session = await page.context().newCDPSession(page);
    try {
      return await inspectScript(script, (expression) => session.send("Runtime.evaluate", {
        expression, throwOnSideEffect: true, returnByValue: true, timeout: INSPECT_COMPUTE_MS,
      }));
    } finally {
      await session.detach().catch(() => { /* the page closed */ });
    }
  })());
}

const EVALUATE_MUTATION =
  /\.(?:click|focus|blur|remove|dispatchEvent|setAttribute|removeAttribute|append|prepend|appendChild|removeChild|insertAdjacent\w*)\s*\(|\.set\??\.\s*call\s*\(|\.(?:value|checked|selected|innerHTML|outerHTML|textContent)\s*=|\.style(?:\.\w+|\[['"][^'"]+['"]\])?\s*=|\b(?:location|window\.location|document\.location)\s*=/;

/** The spelling check, for the engines that cannot enforce the rule themselves. */
export function evaluateMutationReason(script: string): string | null {
  return EVALUATE_MUTATION.test(script) ? READ_ONLY : null;
}
