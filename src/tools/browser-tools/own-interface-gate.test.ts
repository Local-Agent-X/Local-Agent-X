// Agent X's own interface opens in the browser tool signed in as the owner:
// the tool reads it and never acts in it, an open approval card included.
import { beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({ manager: {} as Record<string, unknown>, acted: [] as string[] }));
vi.mock("../../browser/index.js", () => ({
  getBrowserManager: () => seam.manager,
  getSecretBrowserOps: () => ({}),
  closeBrowser: vi.fn(),
  withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
  resetWedgedBrowser: vi.fn(async () => "soft-recovered"),
  BrowserWedgeError: class BrowserWedgeError extends Error {},
}));

import { setBrowserAuthContext } from "../../browser/auth-context.js";
import { PAGE_ACTING_ACTIONS } from "./action-tables.js";
import { createBrowserTools } from "./index.js";
import { ownInterfaceBlock } from "./own-interface-gate.js";

const UI = "http://127.0.0.1:7311/?token=x";
const use = (args: Record<string, unknown>) => createBrowserTools(() => "chat-main")[0].execute({ ...args, _sessionId: "chat-main", _onEvent: () => {} });

beforeEach(() => {
  setBrowserAuthContext("t".repeat(64), "7311");
  seam.acted = [];
  const acts = (name: string) => async () => { seam.acted.push(name); return { ok: true, text: name }; };
  let changes = 0;
  seam.manager = {
    getCurrentUrl: () => UI, fingerprint: async () => `fp-${++changes}`, controlAt: async () => null,
    clickByRef: acts("click"), clickByText: acts("click"), click: acts("click"), pressKey: async () => { seam.acted.push("press"); return "pressed"; },
    observe: async () => ({ title: "", crossOriginIframes: [], page: { lang: "en", takesCard: false, frames: [] }, currentRefs: [{ id: 7, name: "Approve", role: "button", tag: "BUTTON", type: "button" }] }),
  };
});

describe("Agent X's own interface in the browser tool", () => {
  it.each([{ action: "click", ref: 7 }, { action: "click_text", text: "Approve" }, { action: "act", text: "click Approve" }, { action: "press", key: "Enter" }])("presses nothing there: $action", async (args) => {
    const r = await use(args);
    expect(r).toMatchObject({ isError: true, status: "blocked" });
    expect(r.content).toMatch(/Local Agent X's own interface/);
    expect(seam.acted).toEqual([]);
  });

  it("presses the same button anywhere else", async () => {
    seam.manager.getCurrentUrl = () => "https://example.com/";
    expect((await use({ action: "click", ref: 7 })).isError).toBeFalsy();
    expect(seam.acted).toEqual(["click"]);
  });

  it("holds every action that acts on a page, by every name this computer has, and no reading", () => {
    for (const action of PAGE_ACTING_ACTIONS) {
      if (action !== "emulate") expect(ownInterfaceBlock(action, "http://localhost:7311/settings.html"), action).not.toBeNull();
    }
    expect(ownInterfaceBlock("click", "http://[::1]:7311/")).not.toBeNull();
    for (const action of ["navigate", "snapshot", "extract", "screenshot", "scroll", "close"]) expect(ownInterfaceBlock(action, UI), action).toBeNull();
  });

  it("leaves the agent's own apps, other ports and blank pages alone", () => {
    for (const url of ["http://127.0.0.1:7311/apps/notes/", "http://127.0.0.1:57162/apps/notes/", "http://127.0.0.1:3000/", "https://example.com:7311/", "about:blank", ""]) {
      expect(ownInterfaceBlock("click", url), url).toBeNull();
    }
  });
});
