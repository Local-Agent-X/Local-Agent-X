// Website passwords live in the vault and reach a page only through
// browser_fill_from_secret, which fills a secret only on the site it was saved
// for. request_secret had no way to record that site, so a password saved
// through it could never be filled anywhere (2026-10-03).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsStore } from "../secrets.js";
import { createSecretTools } from "./secret-tools.js";
import type { ServerEvent } from "../types.js";

let dir = "";
let store: SecretsStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-secret-tools-"));
  store = new SecretsStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function tool(name: string, events: ServerEvent[]) {
  return createSecretTools(store, (e) => events.push(e)).find((t) => t.name === name)!;
}

describe("a website login through the vault", () => {
  it("request_secret carries the login page to the prompt and says how the password will be used", async () => {
    const events: ServerEvent[] = [];
    const res = await tool("request_secret", events).execute({ name: "TWILIO_PASSWORD", service: "Twilio", reason: "Sign in to the console", url: "https://www.twilio.com/login" });
    expect(events).toEqual([{ type: "secret_request", name: "TWILIO_PASSWORD", service: "Twilio", reason: "Sign in to the console", url: "https://www.twilio.com/login" }]);
    expect(res.content).toContain("browser_fill_from_secret");
  });

  it("request_secrets carries each entry's login page", async () => {
    const events: ServerEvent[] = [];
    await tool("request_secrets", events).execute({ secrets: [
      { name: "TWILIO_USERNAME", reason: "Sign in", url: "https://www.twilio.com/login" },
      { name: "TWILIO_PASSWORD", reason: "Sign in", url: "https://www.twilio.com/login" },
    ] });
    expect(events[0]).toMatchObject({ type: "secrets_request", secrets: [{ url: "https://www.twilio.com/login" }, { url: "https://www.twilio.com/login" }] });
  });

  // The model creates, never replaces (ADR 0005): a stored name is described,
  // not re-prompted, and a second account on the platform is a distinct name.
  it("request_secret does not re-prompt a stored name; it says what it is and asks for a distinct name for another account", async () => {
    store.set("GITHUB_TOKEN", "ghp-work", { service: "GitHub", account: "work@example.com" });
    const events: ServerEvent[] = [];
    const res = await tool("request_secret", events).execute({ name: "GITHUB_TOKEN", service: "GitHub", reason: "Push a repo" });
    expect(events).toEqual([]);
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("already stored (service: GitHub, account: work@example.com)");
    expect(res.content).toContain("not replaced");
    expect(res.content).toContain("GITHUB_TOKEN_<ACCOUNT>");
    expect(res.content).not.toContain("ghp-work");
    expect(store.get("GITHUB_TOKEN")).toBe("ghp-work");
  });

  it("two accounts on one platform coexist under distinct names", async () => {
    store.set("GITHUB_TOKEN", "ghp-work", { service: "GitHub", account: "work@example.com" });
    const events: ServerEvent[] = [];
    await tool("request_secret", events).execute({ name: "GITHUB_TOKEN_PERSONAL", service: "GitHub", reason: "Push to my own repo" });
    expect(events).toEqual([{ type: "secret_request", name: "GITHUB_TOKEN_PERSONAL", service: "GitHub", reason: "Push to my own repo" }]);
    store.set("GITHUB_TOKEN_PERSONAL", "ghp-home", { service: "GitHub", account: "me@example.com" });
    const list = await tool("list_secrets", []).execute({});
    expect(list.content).toContain("GITHUB_TOKEN (GitHub) [work@example.com]");
    expect(list.content).toContain("GITHUB_TOKEN_PERSONAL (GitHub) [me@example.com]");
    expect(store.resolve("{{GITHUB_TOKEN}}:{{GITHUB_TOKEN_PERSONAL}}")).toBe("ghp-work:ghp-home");
  });

  it("list_secrets shows a saved login's site and points to the vault fill, and an API key to a placeholder", async () => {
    store.set("TWILIO_PASSWORD", "pw-value", { url: "https://www.twilio.com/login" });
    store.set("OPENWEATHER_KEY", "key-value");
    const res = await tool("list_secrets", []).execute({});
    expect(res.content).toMatch(/TWILIO_PASSWORD — website login for https:\/\/www\.twilio\.com: fill it with browser_fill_from_secret/);
    expect(res.content).toContain("OPENWEATHER_KEY — use as {{OPENWEATHER_KEY}} in http_request headers");
    expect(res.content).not.toContain("pw-value");
  });
});

// The agent once asked for an Anthropic key so a script could write recipes
// it could have written itself. A key for a model provider now reaches the
// card tagged, so the user is told the agent needs none for its own work, and
// the agent is told the same in the result (2026-10-31).
describe("a key for a model provider", () => {
  it("request_secret tags the card with the provider and tells the agent the work is its own", async () => {
    const events: ServerEvent[] = [];
    const res = await tool("request_secret", events).execute({ name: "ANTHROPIC_API_KEY", service: "Anthropic", reason: "Generate recipes with Claude" });
    expect(events).toEqual([{ type: "secret_request", name: "ANTHROPIC_API_KEY", service: "Anthropic", reason: "Generate recipes with Claude", modelProvider: "Anthropic" }]);
    expect(res.content).toContain("Anthropic is a model provider: you never need its key for your own work");
    expect(res.content).toContain("agent_spawn / op_submit_batch");
  });

  it("request_secrets tags each provider key and names each provider once", async () => {
    const events: ServerEvent[] = [];
    const res = await tool("request_secrets", events).execute({ secrets: [
      { name: "OPENAI_API_KEY", service: "OpenAI", reason: "Summaries" },
      { name: "OPENAI_ORG_ID", service: "OpenAI", reason: "Summaries" },
      { name: "STRIPE_SECRET_KEY", service: "Stripe", reason: "Charges" },
    ] });
    expect(events[0]).toMatchObject({ type: "secrets_request", secrets: [
      { name: "OPENAI_API_KEY", modelProvider: "OpenAI" },
      { name: "OPENAI_ORG_ID", modelProvider: "OpenAI" },
      { name: "STRIPE_SECRET_KEY" },
    ] });
    expect((events[0] as { secrets: Array<Record<string, unknown>> }).secrets[2]).not.toHaveProperty("modelProvider");
    expect(res.content.split("OpenAI is a model provider").length).toBe(2);
  });

  it("an ordinary credential is untouched", async () => {
    const events: ServerEvent[] = [];
    const res = await tool("request_secret", events).execute({ name: "RESEND_API_KEY", service: "Resend", reason: "Send mail" });
    expect(events[0]).not.toHaveProperty("modelProvider");
    expect(res.content).not.toContain("model provider");
  });
});

// A remote MCP server's sign-in is kept in the vault under MCP_OAUTH_ names
// (mcp-client/oauth-tokens.ts). Those are the app's own: the agent is never
// told about them and never asks for one.
describe("the app's own sign-ins in the vault", () => {
  it("are left out of list_secrets and get_secret_meta, and request_secret refuses their names", async () => {
    store.appHeldVault().set("MCP_OAUTH_0123456789ABCDEF_01234567_ACCESS", "at-hidden", { service: "MCP sign-in (mcp.example.com)" });
    store.set("GITHUB_TOKEN", "ghp-work", { service: "GitHub" });
    const events: ServerEvent[] = [];
    const listed = await tool("list_secrets", events).execute({});
    expect(listed.content).toContain("GITHUB_TOKEN");
    expect(listed.content).not.toContain("MCP_OAUTH_");
    expect((await tool("get_secret_meta", events).execute({ name: "MCP_OAUTH_0123456789ABCDEF_01234567_ACCESS" })).isError).toBe(true);
    expect((await tool("request_secret", events).execute({ name: "mcp_oauth_0123456789abcdef_01234567_refresh", reason: "try" })).isError).toBe(true);
    expect((await tool("request_secrets", events).execute({ secrets: [{ name: "OK_NAME", reason: "a" }, { name: "MCP_OAUTH_0123456789ABCDEF_01234567_ACCESS", reason: "b" }] })).isError).toBe(true);
    expect(events).toEqual([]);
  });

  it("list_secrets says none are stored when only the app's own are", async () => {
    store.appHeldVault().set("MCP_OAUTH_0123456789ABCDEF_01234567_RECORD", "{}", { service: "MCP sign-in (mcp.example.com)" });
    expect((await tool("list_secrets", []).execute({})).content).toMatch(/^No secrets stored/);
  });
});
