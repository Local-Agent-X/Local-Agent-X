/**
 * A page for press tests, driven by the real external-Chrome backend: it counts
 * the presses that reach it and answers as a real one was seen to. A dialog
 * holds it: a press or a read waits until the dialog is answered, and a click
 * the engine still had running then goes on to land.
 *
 * A press the browser tool makes is judged first (press-guard.ts): the mouse goes
 * to the control when it can be pressed, the page is read, and the button goes
 * down. The page answers that read as a shop's page with this one button.
 */
import type { Dialog, Page } from "playwright";
import { installDialogHandler } from "./dialog-handler.js";
import { BrowserManager } from "./manager.js";
import type { DurableRef, ObservationRegistry } from "./observation.js";

const log = (...lines: string[]) => new Error(`locator.click: Timeout exceeded.\nCall log:\n${lines.map((l) => `  - ${l}`).join("\n")}`);
/** What Playwright's log says of a click it could not make, and of one it made and got no answer to. */
export const COVERED = log("waiting for getByRole('button')", "attempting click action", "<div id=\"o\"></div> intercepts pointer events", "retrying click action");
export const HUNG = log("waiting for getByRole('button')", "attempting click action", "done scrolling", "performing click action");

export interface PagePlan {
  /** What a press on the control does: `opens` a dialog, keeps the page `busyMs`. */
  onPress?: { opens?: string; busyMs?: number; chooserAfterMs?: number };
  /** The control lets no click through until then (ms after the start); a click at its point goes through. */
  uncoveredAtMs?: number;
  /** What lies over the middle of the control and is not it; without it a click there presses the control. */
  under?: string;
  /** A dialog of the page's own, opened then. */
  dialogAtMs?: number;
  ids?: DurableRef["ids"];
}

export function pressPage(plan: PagePlan) {
  const startedAt = Date.now();
  let presses = 0;
  let busyUntil = 0;
  let open = 0;
  let onDialog: (dialog: Dialog) => void = () => {};
  const tick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const opens = (message: string) => {
    open++;
    const close = async () => { open--; };
    onDialog({ type: () => "confirm", message: () => message, defaultValue: () => "", accept: close, dismiss: close } as unknown as Dialog);
  };
  if (plan.dialogAtMs !== undefined) setTimeout(() => opens("Still there?"), plan.dialogAtMs);
  /** Resolves when the page runs script again. */
  const answers = async () => { while (open > 0 || Date.now() < busyUntil) await tick(50); };
  const covered = () => Date.now() - startedAt < (plan.uncoveredAtMs ?? 0);
  let chosen: ((chooser: unknown) => void) | null = null;
  const land = () => {
    presses++;
    if (plan.onPress?.busyMs) busyUntil = Date.now() + plan.onPress.busyMs;
    if (plan.onPress?.opens) opens(plan.onPress.opens);
    if (plan.onPress?.chooserAfterMs !== undefined) setTimeout(() => chosen?.({ isMultiple: () => false, setFiles: async () => {} }), plan.onPress.chooserAfterMs);
  };
  /** The engine's click: checks, then presses, then waits for the page, for `timeout` in all. */
  const click = async (timeout: number): Promise<void> => {
    const until = Date.now() + timeout;
    while (open > 0 || Date.now() < busyUntil || covered()) { if (Date.now() >= until) throw COVERED; await tick(50); }
    land();
    while (open > 0 || Date.now() < busyUntil) { if (Date.now() >= until) throw HUNG; await tick(50); }
  };
  /** Input handed to the engine: it waits its turn, however long. */
  const input = async () => { await answers(); land(); await answers(); };
  /** The engine puts the mouse on the control once it can be pressed. */
  const hover = async (timeout: number): Promise<void> => {
    const until = Date.now() + timeout;
    while (open > 0 || Date.now() < busyUntil || covered()) { if (Date.now() >= until) throw COVERED; await tick(50); }
  };
  const facts = {
    url: "https://shop.example/", card: {}, frames: [], inert: false, label: "Place your order", names: ["Place your order"], tag: "BUTTON", ident: "",
    controls: [{ name: "Place your order", tag: "BUTTON", type: "submit", role: "button", lang: "" }],
  };
  const mainFrame = { evaluateHandle: async () => { await answers(); return { getProperty: async () => ({ jsonValue: async () => facts }) }; } };
  const loc = {
    first: () => loc, nth: () => loc, count: async () => { await answers(); return 1; }, scrollIntoViewIfNeeded: async () => {}, textContent: async () => "Pay", boundingBox: async () => ({ x: 0, y: 0, width: 10, height: 10 }),
    waitForElementState: async () => {}, hover: ({ timeout }: { timeout: number }) => hover(timeout),
    // Asked for the control among what was found (by ref, by text), and what lies at its middle (press-point.ts).
    evaluateAll: async (_fn: unknown, of?: unknown) => { await answers(); return of ? { at: [0], same: true } : { at: 0, control: true, name: "Place your order", count: 1 }; },
    elementHandle: async () => loc,
    evaluate: async (fn: unknown) => { await answers(); return !String(fn).includes("deepHit") ? false : plan.under ? { by: plan.under } : { x: 5, y: 5 }; }, click: ({ timeout }: { timeout: number }) => click(timeout),
  };
  const page = {
    on: (event: string, handler: (dialog: Dialog) => void) => { if (event === "dialog") onDialog = handler; },
    url: () => "https://shop.example/", isClosed: () => false, viewportSize: () => null, frames: () => [], mainFrame: () => mainFrame, context: () => ({ newCDPSession: async () => { throw new Error("CDP session is only available in Chromium"); } }), title: async () => "",
    getByRole: () => loc, getByText: () => loc, locator: () => loc, waitForSelector: answers, click: (_selector: string, { timeout }: { timeout: number }) => click(timeout),
    mouse: { click: input, move: async () => {}, down: input, up: async () => {} }, keyboard: { down: (key: string) => (key === "Enter" || key === " " || key === "Space" ? input() : Promise.resolve()), up: async () => {} },
    evaluate: async () => { await answers(); return undefined; }, waitForTimeout: tick,
    waitForEvent: (_event: string, { timeout }: { timeout: number }) => new Promise((resolve, reject) => { chosen = resolve; setTimeout(() => reject(new Error("no chooser")), timeout); }),
  } as unknown as Page;
  installDialogHandler(page);
  const ref = { id: 1, signature: "s", name: "Place your order", role: "button", tag: "BUTTON", type: "submit", xpath: "/button[1]", ids: plan.ids, inViewport: true, lastSeen: 1, rect: { x: 5, y: 5, width: 9, height: 9 } } as DurableRef;
  const seen = { url: "", title: "", isInitial: false, offscreenCount: 0, totalCount: 1, added: [], removed: [], changed: [], currentRefs: [ref], obstructions: [], dialogs: [], crossOriginIframes: [] };
  const registry = { recoverStaleRef: () => ref, observe: async () => { await answers(); return seen; } } as unknown as ObservationRegistry;
  const manager = Object.assign(Object.create(BrowserManager.prototype) as object, { registry, page, getPage: async () => { await answers(); return page; } }) as unknown as BrowserManager;
  return { page, manager, presses: () => presses, openDialog: () => opens("Still there?"), busyFor: (ms: number) => { busyUntil = Date.now() + ms; } };
}
