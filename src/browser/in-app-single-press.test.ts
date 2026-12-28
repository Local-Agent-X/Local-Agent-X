// One call presses the in-app view once: input the desktop or the page gives no
// answer to counts as sent, and no other way of clicking follows it.
import type { Page } from "playwright";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./bridge-client.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./bridge-client.js")>()), browserExec: vi.fn(), browserInput: vi.fn(), browserLifecycle: vi.fn(async () => ({})), browserUpload: vi.fn() }));
vi.mock("./stability.js", () => ({ waitForStability: vi.fn(async () => {}) }));

import { browserExec, browserInput, browserUpload, BridgeTimeoutError, BridgeUnavailableError } from "./bridge-client.js";
import { clickRefInApp, clickTextInApp, USER_TOOK_WHEEL, type InAppActionContext } from "./in-app-actions.js";
import { clickSelectorOrTextFallback } from "./in-app-selector-actions.js";
import { uploadRefInApp } from "./in-app-upload.js";
import { parseKeyPress, pressKeyInApp } from "./key-press.js";
import type { DurableRef, ObservationRegistry } from "./observation.js";
import { runAsPressingCall } from "./single-press.js";

const input = vi.mocked(browserInput);
const exec = vi.mocked(browserExec);
const REF = { id: 1, name: "Pay", role: "button", tag: "BUTTON", type: "submit", xpath: "/button[1]", inViewport: true, rect: { x: 5, y: 5, width: 9, height: 9 } } as DurableRef;
const EMPTY = { url: "", title: "", added: [], removed: [], changed: [], currentRefs: [], obstructions: [], dialogs: [], crossOriginIframes: [] };
const observe = vi.fn(async (): Promise<unknown> => EMPTY);
const ctx = { viewId: "v", page: { url: () => "https://shop.example/" } as unknown as Page, registry: { get: () => REF, recoverStaleRef: () => REF, observe } as unknown as ObservationRegistry, retryDelayMs: 0, settleMs: 0 } as InAppActionContext;
/** How often the mouse button or a key went down. */
const downs = () => input.mock.calls.filter(([, event]) => event.type === "mouseDown" || event.type === "keyDown").length;
const failsOn = (type: string, error: Error) => input.mockImplementation(async (_view, event) => { if (event.type === type) throw error; return undefined; });
const HIT = { found: true, via: "role", x: 5, y: 5, w: 9, h: 9, dpr: 1, zoom: 1, tag: "BUTTON", type: "", editable: false };
const TIMEOUT = new BridgeTimeoutError("input", "v", 5_000);

let synthetic = 0;
let pointIsClear = true;
let scriptedClick: () => Promise<unknown> = async () => ({ ok: true });
beforeEach(() => {
  vi.clearAllMocks();
  input.mockResolvedValue(undefined);
  observe.mockImplementation(async () => EMPTY);
  synthetic = 0; pointIsClear = true; scriptedClick = async () => ({ ok: true });
  exec.mockImplementation(async (_view, script) => {
    if (script.includes("el.click()")) { synthetic++; return scriptedClick(); }
    return script.includes("elementFromPoint(lx, ly)") && !script.includes("ROLE_SEL") ? { ok: true, clear: pointIsClear, x: 5, y: 5 } : HIT;
  });
});

const WAYS: Array<[string, () => Promise<string>]> = [
  ["a ref", async () => (await clickRefInApp(ctx, 1)).text],
  ["its text", async () => (await clickTextInApp(ctx, "Pay")).text],
  ["a selector", async () => String(await clickSelectorOrTextFallback("v", "text=Pay", ctx))],
  ["a key", () => pressKeyInApp("v", parseKeyPress("Enter"), { guard: false })],
];

describe("a press in the in-app view", () => {
  it.each(WAYS)("is sent once when the desktop does not say it arrived (%s)", async (way, press) => {
    failsOn(way === "a key" ? "keyDown" : "mouseDown", TIMEOUT);
    expect(await press()).toMatch(/It is not known whether the press reached the page|its effect is unknown\. Do NOT press it again/);
    expect([downs(), synthetic]).toEqual([1, 0]);
  });

  it.each(WAYS)("fails as before when there is no desktop to send it to (%s)", async (way, press) => {
    failsOn(way === "a key" ? "keyDown" : "mouseDown", new BridgeUnavailableError("input"));
    await expect(press()).rejects.toThrow("not running under the desktop app");
  });

  it("is reported as sent when the page cannot be read after it", async () => {
    observe.mockRejectedValue(new Error("page scan exceeded 10000ms"));
    const { ok, text } = await clickRefInApp(ctx, 1);
    expect(ok).toBe(true);
    expect(text).toContain("its effect is unknown");
    expect(downs()).toBe(1);
  });

  it("was not made when the user had the view before the button went down, and was when they took it after", async () => {
    input.mockImplementation(async (_view, event) => (event.type === "mouseDown" ? { userActive: true } : undefined));
    expect((await clickRefInApp(ctx, 1)).text).toBe(USER_TOOK_WHEEL);
    input.mockImplementation(async (_view, event) => (event.type === "mouseUp" ? { userActive: true } : undefined));
    expect((await clickRefInApp(ctx, 1)).text).toContain("It is not known whether the press reached the page");
  });
});

describe("a call that has ended", () => {
  it.each(WAYS)("sends no press afterwards (%s)", async (_way, press) => {
    const stop = new AbortController();
    await runAsPressingCall(30_000, stop.signal, async (pressed) => {
      exec.mockImplementation(async (_view, script) => { stop.abort(); return script.includes("elementFromPoint(lx, ly)") && !script.includes("ROLE_SEL") ? { ok: true, clear: true, x: 5, y: 5 } : HIT; });
      await expect(press()).rejects.toThrow("the call had ended");
      expect(pressed()).toBe("none");
    });
    expect(downs()).toBe(0);
  });
});

describe("a selector whose point is covered, clicked by script", () => {
  it("is not clicked again by its text when the script gives no answer", async () => {
    pointIsClear = false;
    scriptedClick = async () => { throw new BridgeTimeoutError("exec", "v", 10_000); };
    expect(await clickSelectorOrTextFallback("v", "text=Pay", ctx)).toContain("its effect is unknown");
    expect([downs(), synthetic]).toEqual([0, 1]);
  });

  it("still goes by its text when the script says it clicked nothing", async () => {
    pointIsClear = false;
    scriptedClick = async () => ({ ok: false, error: "not-clickable" });
    expect(await clickSelectorOrTextFallback("v", "text=Pay", ctx)).toContain('resolved via visible text "Pay"');
    expect(downs()).toBe(1);
  });
});

it("an upload whose control was pressed for its chooser and got no answer says so", async () => {
  vi.mocked(browserUpload).mockRejectedValue(new BridgeTimeoutError("upload", "v", 8_000));
  const { ok, text } = await uploadRefInApp(ctx, 1, ["a.txt"]);
  expect(ok).toBe(false);
  expect(text).toContain("the control was pressed to open its file chooser\nThe press was sent");
  expect(browserUpload).toHaveBeenCalledOnce();
});
