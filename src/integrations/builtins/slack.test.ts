// The setup steps are followed by hand on Slack's site, so each name in them
// has to be one Slack shows, and the token they end in has to carry every scope
// the connector's calls need.
import { describe, it, expect } from "vitest";
import { slackIntegration } from "./slack.js";

const steps = slackIntegration.authInstructions.split("\n");
const stepWith = (text: string) => steps.findIndex((step) => step.includes(text));

/** The bot scope Slack requires for each call the bot token makes. */
const BOT_SCOPE_BY_PATH: Record<string, string> = {
  "/chat.postMessage": "chat:write",
  "/conversations.list": "channels:read",
  "/users.list": "users:read",
};

describe("slack's setup steps", () => {
  it("create the app by the choices Slack's site shows", () => {
    expect(slackIntegration.authInstructions).not.toMatch(/from scratch/i);
    expect(steps[stepWith("Create New App")]).toContain("Create New App → Pick features → Continue");
  });

  it("go from creating the app to its token in the order Slack's site does", () => {
    const order = ["api.slack.com/apps", "Pick features", "click Create", "Bot Token Scopes", "Install to Workspace", "xoxb-"].map(stepWith);
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("name every scope the bot token's calls need", () => {
    const botPaths = slackIntegration.endpoints.filter((e) => e.authScope !== "user").map((e) => e.path);
    expect(botPaths.sort()).toEqual(Object.keys(BOT_SCOPE_BY_PATH).sort());

    const scopeStep = steps[stepWith("Bot Token Scopes")];
    for (const path of botPaths) expect(scopeStep, path).toContain(BOT_SCOPE_BY_PATH[path]);
  });
});
