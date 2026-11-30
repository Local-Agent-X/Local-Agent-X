// Discord takes a bot token only as `Authorization: Bot <token>` and answers
// the same token sent as Bearer with 401: Settings' Test button failed for a
// good token, and the agent was told to send it as a Bearer token.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discordIntegration } from "./discord.js";
import { IntegrationRegistry } from "../registry.js";
import type { SecretAvailabilityPort } from "../../credentials/requirements.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-discord-integration-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const vault = (...names: string[]): SecretAvailabilityPort => ({ has: (name) => names.includes(name) });

describe("discord's bot token", () => {
  it("is declared as `Authorization: Bot`, the only form Discord accepts", () => {
    expect(discordIntegration.auth).toEqual({ type: "header", header: "Authorization", value: "Bot {{DISCORD_BOT_TOKEN}}" });
  });

  it("is taught to the model as that header, never as a Bearer token", () => {
    const registry = new IntegrationRegistry(dir, vault("DISCORD_BOT_TOKEN"));
    registry.markInstalled("discord", true);
    const ctx = registry.getAgentContext();

    expect(ctx).toContain('Auth: send the header "Authorization: Bot {{DISCORD_BOT_TOKEN}}" on every call, exactly as written');
    expect(ctx).not.toContain("Bearer {{DISCORD_BOT_TOKEN}}");
  });
});
