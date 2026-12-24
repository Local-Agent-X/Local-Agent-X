// The setup steps on the bot channel cards (public/js/settings-bot-channels.js),
// read as the page draws them, with the server answers faked.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const script = readFileSync(join(process.cwd(), "public", "js", "settings-bot-channels.js"), "utf-8");

function drawnSteps(channel: string): string[] {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = '<div id="bot-channel-cards"></div>';
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiJson = vi.fn(async () => ({ state: "disconnected", secrets: [], allowedChatIds: [] }));
  runtime.apiPost = vi.fn(async () => ({}));
  window.eval(script);
  window.eval("botChannelsInit()");
  return [...window.document.querySelectorAll(`#chan-body-${channel} .chan-steps li`)].map((li) => li.textContent ?? "");
}

describe("the Slack card's setup steps", () => {
  it("creates the app through the choices Slack's dialog offers", () => {
    const steps = drawnSteps("slack");
    expect(steps.slice(0, 2)).toEqual([
      "Open api.slack.com/apps → Create New App → Pick features → Continue.",
      "Enter an App Name, pick your workspace, click Continue until the review page, then click Create (Create Anyway if it warns about missing scopes).",
    ]);
    expect(steps.join("\n")).not.toMatch(/from scratch/i);
  });

  it("goes on to Socket Mode, the bot scopes, the message event and the Messages Tab", () => {
    const rest = drawnSteps("slack").slice(-6);
    expect(rest[0]).toMatch(/Socket Mode.*connections:write/);
    expect(rest[1]).toMatch(/OAuth & Permissions.*chat:write, im:history.*install the app.*Bot User OAuth Token/);
    expect(rest[2]).toMatch(/Event Subscriptions.*message\.im/);
    expect(rest[3]).toMatch(/App Home.*Messages Tab/);
  });
});
