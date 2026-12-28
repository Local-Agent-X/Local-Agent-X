// One call of the browser tool presses a page once, says truly whether it did,
// and presses nothing after it has ended. The tool, its gates and the external-
// Chrome backend are real; the page is a stand-in that counts its presses.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({ manager: null as unknown, resets: 0, asked: [] as string[], onAsk: null as null | (() => void) }));
vi.mock("../../browser/index.js", () => ({
  getBrowserManager: () => seam.manager, closeBrowser: vi.fn(), withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
  resetWedgedBrowser: vi.fn(async () => { seam.resets++; return "cdp-reset"; }), BrowserWedgeError: class BrowserWedgeError extends Error {},
}));
vi.mock("../../approval-manager.js", () => ({ getApprovalManager: () => ({ requestApprovalDetailed: async (card: { context: string }) => { seam.asked.push(card.context); seam.onAsk?.(); return { approved: true }; } }) }));
vi.mock("../../browser/stability.js", () => ({ waitForStability: vi.fn(async () => {}) }));
vi.mock("./upload.js", () => ({ handleUpload: async (manager: { uploadByRef(ref: number, files: string[]): Promise<{ ok: boolean; text: string }> }) => { const r = await manager.uploadByRef(1, ["a.txt"]); return { content: r.text, isError: !r.ok }; } }));

import { handleNextDialog } from "../../browser/dialog-handler.js";
import { pressPage, type PagePlan } from "../../browser/press-page.test-helper.js";
import { createBrowserTools } from "./index.js";
import { _resetPurchaseGuardForTest } from "./purchase-guard.js";

type Page = ReturnType<typeof pressPage>;
const WAYS: Record<string, Record<string, unknown>> = {
  ref: { action: "click", ref: 1 }, text: { action: "click_text", text: "Place your order" }, selector: { action: "click", selector: "#place-order" }, act: { action: "act", text: "click Place your order" },
  Enter: { action: "press", key: "Enter" }, Space: { action: "press", key: "Space" }, upload: { action: "upload", ref: 1 },
};
const CLICKS = ["ref", "text", "selector", "act"];
const KEYS = ["Enter", "Space"];

let settled = false;
function start(page: Page, way: string, signal?: AbortSignal) {
  seam.manager = page.manager;
  settled = false;
  const at = Date.now();
  let ms = 0;
  const running = Promise.resolve(createBrowserTools(() => "s")[0].execute({ ...WAYS[way], _sessionId: "s", _onEvent: () => {} }, signal)).then((r) => { settled = true; ms = Date.now() - at; return r; });
  return running.then((r) => ({ failed: r.isError === true, text: String(r.content), ms }));
}
async function finish(page: Page, way: string, signal?: AbortSignal) {
  const result = start(page, way, signal);
  for (let i = 0; i < 400 && !settled; i++) await vi.advanceTimersByTimeAsync(100);
  return result;
}
async function run(plan: PagePlan, way: string) {
  const page = pressPage(plan);
  return { page, ...(await finish(page, way)) };
}
/** What the next order card on the site says of the one before. */
async function nextCard() {
  seam.asked.length = 0;
  seam.onAsk = null;
  await run({}, "ref");
  return seam.asked[0];
}

beforeEach(() => { vi.useFakeTimers(); seam.asked.length = 0; seam.resets = 0; seam.onAsk = null; _resetPurchaseGuardForTest(); });
afterEach(() => { vi.useRealTimers(); });

describe("a press the page answers with a dialog", () => {
  it.each(CLICKS)("is made once and comes back with the dialog (%s)", async (way) => {
    const { page, failed, text, ms } = await run({ onPress: { opens: "Sure?" } }, way);
    expect([page.presses(), failed, seam.resets]).toEqual([1, false, 0]);
    expect(text).toContain("The press was made, and a dialog is open");
    expect(text).toContain('confirm: "Sure?"');
    expect(text).toContain("ORDER BUTTON PRESSED");
    expect(ms).toBeLessThan(5_000);
    expect(await nextCard()).toContain("An order was already placed");
  });

  it.each(KEYS)("is made once by a key, which is not known to have come before the dialog (%s)", async (way) => {
    const { page, failed, text, ms } = await run({ onPress: { opens: "Sure?" } }, way);
    expect([page.presses(), failed, seam.resets]).toEqual([1, false, 0]);
    expect(text).toContain("It is not known whether the press opened it");
    expect(text).toContain("ORDER BUTTON MAY HAVE BEEN PRESSED");
    expect(ms).toBeLessThan(3_000);
    expect(await nextCard()).toContain("whether that order went through is not known");
  });
});

describe("a dialog that has nothing to do with the press", () => {
  it.each(CLICKS)("is not taken for its answer: nothing was pressed, and nothing is later (%s)", async (way) => {
    const { page, failed, text } = await run({ uncoveredAtMs: 3_000, dialogAtMs: 1_500 }, way);
    expect([page.presses(), failed]).toEqual([0, true]);
    expect(text).toContain("Nothing was pressed: a dialog is open");
    expect(text).not.toContain("ORDER BUTTON");
    await handleNextDialog(page.page, "accept");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(page.presses()).toBe(0);
    expect(await nextCard()).not.toContain("already");
  });

  it.each([...CLICKS, ...KEYS, "upload"])("holds a press it opened before: none is made, then or later (%s)", async (way) => {
    const page = pressPage({});
    seam.onAsk = page.openDialog;
    const { failed, text, ms } = await finish(page, way);
    expect([page.presses(), failed]).toEqual([0, true]);
    // `act` reads the page once more before it looks for a control, and waits there.
    if (way !== "act") {
      expect(text).toContain("Nothing was pressed: a dialog is open");
      expect(ms).toBeLessThan(3_000);
    }
    await handleNextDialog(page.page, "accept");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.presses()).toBe(0);
  });
});

describe("a page that does not answer the press", () => {
  it.each([...CLICKS, ...KEYS])("was pressed once, and is said not to have answered (%s)", async (way) => {
    const { page, failed, text, ms } = await run({ onPress: { busyMs: 40_000 } }, way);
    expect([page.presses(), failed, seam.resets]).toEqual([1, false, 0]);
    expect(text).toContain("its effect is unknown. Do NOT press it again");
    expect(ms).toBeLessThan(28_000);
  });

  it.each([...CLICKS, ...KEYS])("is read as usual when it answers in time (%s)", async (way) => {
    const { page, failed, text } = await run({ onPress: { busyMs: 9_000 } }, way);
    expect([page.presses(), failed]).toEqual([1, false]);
    expect(text).not.toContain("unknown");
  });
});

describe("a call that has ended", () => {
  // Enter has nothing to wait for: it is handed to the engine while the call lasts.
  it.each([...CLICKS, "Space", "upload"])("presses nothing afterwards, whether its time ran out or it was stopped (%s)", async (way) => {
    for (const stopped of [false, true]) {
      const page = pressPage({});
      const stop = new AbortController();
      seam.onAsk = () => { page.busyFor(stopped ? 5_000 : 40_000); if (stopped) stop.abort(); };
      const { failed } = await finish(page, way, stop.signal);
      await vi.advanceTimersByTimeAsync(60_000);
      expect([page.presses(), failed], `stopped: ${stopped}`).toEqual([0, true]);
    }
  });
});

describe("a control that lets no click through", () => {
  it.each([["id", { id: "tos" }], ["id and name", { id: "tos", name: "tos" }], ["id, name and test hook", { id: "tos", name: "tos", testId: "tos" }]])("is still pressed at its point in the end: %s", async (_what, ids) => {
    const { page, failed, text, ms } = await run({ uncoveredAtMs: 600_000, ids }, "ref");
    expect([page.presses(), failed]).toEqual([1, false]);
    expect(text).toContain("via coords");
    // What lies over the control may have taken the click.
    expect(text).toContain("ORDER BUTTON MAY HAVE BEEN PRESSED");
    expect(ms).toBeLessThan(27_500);
  });

  it.each([["named", {}], ["with an id", { id: "tos" }]])("is not pressed at its point when something else lies there, which the answer names (%s)", async (_what, ids) => {
    const { page, failed, text, ms } = await run({ uncoveredAtMs: 600_000, under: "button#subscribe", ids }, "ref");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([page.presses(), failed]).toEqual([0, true]);
    expect(text).toContain("Nothing was pressed: button#subscribe lies over the control");
    expect(text).not.toContain("ORDER BUTTON");
    expect(ms).toBeLessThan(28_000);
    expect(await nextCard()).not.toContain("already");
  });

  it("is given no file when something else lies over it", async () => {
    const { page, failed, text } = await run({ uncoveredAtMs: 600_000, under: "div#veil" }, "upload");
    expect([page.presses(), failed]).toEqual([0, true]);
    expect(text).toContain("div#veil lies over the control");
  });

  it.each([5_000, 12_000, 20_000])("is pressed when it does after %i ms", async (uncoveredAtMs) => {
    const { page, failed, text } = await run({ uncoveredAtMs, ids: { id: "o" } }, "ref");
    expect([page.presses(), failed]).toEqual([1, false]);
    expect(text).not.toContain("via coords");
  });
});

describe("an upload through a control", () => {
  it.each([0, 4_400, 12_000])("gets its file in when the chooser opens %i ms after the one press", async (chooserAfterMs) => {
    const { page, failed, text } = await run({ onPress: { chooserAfterMs } }, "upload");
    expect([page.presses(), failed]).toEqual([1, false]);
    expect(text).toContain("1 file: a.txt");
  });

  it("comes back with the dialog when that is what the press opened", async () => {
    const { page, failed, text, ms } = await run({ onPress: { opens: "Upload?" } }, "upload");
    expect([page.presses(), failed]).toEqual([1, true]);
    expect(text).toContain("a dialog opened, so no file went in");
    expect(text).toContain('confirm: "Upload?"');
    expect(ms).toBeLessThan(5_000);
  });

  it("says that none had opened in the time it waited", async () => {
    const { page, failed, text, ms } = await run({}, "upload");
    expect([page.presses(), failed]).toEqual([1, true]);
    expect(text).toMatch(/pressed once and no file chooser had opened \d+ s later/);
    expect(ms).toBeLessThan(27_500);
  });
});
