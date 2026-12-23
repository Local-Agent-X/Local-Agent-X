import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ sent: [] as Array<[string, string | null]> }));
vi.mock("../../chat-ws/app-message.js", () => ({
  isUserChat: (id: string) => id.startsWith("chat-"),
  sendAppMessageWhenIdle: (id: string, compose: () => string | null) => { h.sent.push([id, compose()]); return true; },
}));
import { handBackBrowser, holdBrowser } from "../../browser/live-view/user-hold.js";
import { userHoldBlock } from "./user-hold-gate.js";

const nothing = async () => {};
beforeEach(() => { h.sent.length = 0; });
afterEach(async () => { await handBackBrowser("chat-1", { quiet: true }); await handBackBrowser("cron-1", { quiet: true }); });

describe("the agent's browser call while the owner has the browser", () => {
  it("runs when nobody holds it", async () => { expect(await userHoldBlock("chat-1", 0)).toBeNull(); });
  it("is refused, and the chat carries on once handed back", async () => {
    holdBrowser("chat-1", nothing);
    const refusal = await userHoldBlock("chat-1", 0);
    expect(refusal?.metadata).toMatchObject({ browserStatus: "held-by-user", recovery: expect.stringContaining("end your turn") });
    expect(h.sent).toEqual([]);
    await handBackBrowser("chat-1");
    expect(h.sent).toEqual([["chat-1", expect.stringContaining("handed it back")]]);
  });
  it("a background session is not promised a message it will not get", async () => {
    holdBrowser("cron-1", nothing);
    expect((await userHoldBlock("cron-1", 0))?.metadata?.recovery).not.toContain("the app tells you");
    await handBackBrowser("cron-1");
    expect(h.sent).toEqual([]);
  });
});
