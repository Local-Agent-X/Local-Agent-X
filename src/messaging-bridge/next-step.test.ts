import { describe, expect, it } from "vitest";
import { botChannelNextStep } from "./next-step.js";
import type { BotStatus } from "./connection.js";

const base: BotStatus = { state: "connected", botName: "laxbot", error: null, allowedChatIds: [], claimWindowMsRemaining: 0 };
const next = (status: Partial<BotStatus>, hasToken = true) => botChannelNextStep("Discord", { ...base, ...status }, hasToken);

// The agent helping a user set up a channel reads what is actually left,
// in the order the setup goes.
describe("a bot channel's next step", () => {
  it("before connecting: the token, then Connect", () => {
    expect(next({ state: "disconnected" }, false)).toMatch(/pastes the bot token in Settings → Communication → Discord/);
    expect(next({ state: "disconnected" })).toMatch(/clicks Connect/);
  });

  it("a failed connect names the reason", () => {
    expect(next({ state: "error", error: "Discord refused the token: 401" })).toContain("Discord refused the token: 401");
  });

  it("a Discord bot in no server must be added to one first, by the user, in their own browser", () => {
    const step = next({ inServer: false });
    expect(step).toMatch(/in no server/);
    expect(step).toMatch(/addUrl in their own browser/);
    expect(step).toMatch(/QR Code/);
  });

  it("then the claim, and the window while it is open", () => {
    expect(next({ inServer: true, chatUrl: "https://discord.com/users/9" })).toMatch(/Claim ownership.*within 2 minutes \(chatUrl opens the chat\)/);
    expect(next({ claimWindowMsRemaining: 61_000 })).toMatch(/open for 61s/);
  });

  it("an owned bot is set up", () => {
    expect(next({ allowedChatIds: ["111111111111111111"] })).toMatch(/^Set up/);
  });
});
