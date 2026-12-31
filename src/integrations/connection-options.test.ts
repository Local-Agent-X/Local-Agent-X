/** What connection_options tells the agent (connection-options.ts), over a real registry and vault. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRequiredRequirement } from "../credentials/requirements.js";
import { MCP_SERVER_CATALOG } from "../mcp-client/catalog.js";
import { PROVIDERS } from "../providers/registry.js";
import { getSecretsStoreSingleton, setSecretsStoreSingleton, type SecretsStore } from "../secrets.js";
import { messagingChannelIds } from "../session/channel-registry.js";
import { ownsEmailConfig } from "../tools/email-config.js";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { connectionRoutes, describeConnectionOptions, routesFor, type ConnectionRoute } from "./connection-options.js";
import { IntegrationRegistry, setActiveIntegrationRegistry } from "./registry.js";

let dir: string;
let vault: Map<string, string>;
let before: { data?: string; store: SecretsStore | null };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "connection-options-"));
  before = { data: process.env.LAX_DATA_DIR, store: getSecretsStoreSingleton() };
  process.env.LAX_DATA_DIR = dir;
  vault = new Map();
  const store = { has: (name: string) => vault.has(name), get: (name: string) => vault.get(name) } as unknown as SecretsStore;
  setSecretsStoreSingleton(store);
  setActiveIntegrationRegistry(new IntegrationRegistry(dir, store));
});

afterEach(() => {
  setActiveIntegrationRegistry(null);
  setSecretsStoreSingleton(before.store as SecretsStore);
  if (before.data === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before.data;
  rmSync(dir, { recursive: true, force: true });
});

const named = (routes: readonly ConnectionRoute[], name: string): ConnectionRoute => {
  const route = routes.find((r) => r.name === name);
  if (!route) throw new Error(`no route named ${name}`);
  return route;
};

describe("connection_options", () => {
  it("lists every integration, channel, catalog server and model provider the app has", async () => {
    const names = new Set((await connectionRoutes()).map((route) => route.name));
    const has = [...BUILTIN_INTEGRATIONS.map((i) => i.name), ...MCP_SERVER_CATALOG.map((e) => e.label), ...Object.values(PROVIDERS).map((p) => p.label)];
    expect(has.filter((name) => !names.has(name))).toEqual([]);
    expect((await connectionRoutes()).filter((route) => route.kind === "chat channel")).toHaveLength(messagingChannelIds().length);
  });

  it("gives both Gmail routes, and says the Google button cannot work before an app exists", async () => {
    const routes = await connectionRoutes();
    const gmail = routesFor("my nutrishop gmail", routes).map((route) => route.name);
    expect(gmail).toContain("Google");
    expect(gmail).toContain("Email (SMTP/IMAP)");
    expect(named(routes, "Google").state).toBe("blocked");
    const text = describeConnectionOptions("Gmail", routes);
    expect(text).toContain("let them pick");
    expect(text).toContain("The sign-in button cannot work yet");
    expect(text).toContain("2-Step Verification");
  });

  it("says a sign-in can be used once its app is there: Microsoft's from LAX, Google's only the user's own", async () => {
    writeFileSync(join(dir, "oauth-clients.json"), JSON.stringify({ google: { clientId: "1-a.apps.googleusercontent.com" }, microsoft: { clientId: "lax-ms-app" } }));
    expect(named(await connectionRoutes(), "Microsoft 365").state).toBe("ready");
    expect(named(await connectionRoutes(), "Google").state).toBe("blocked");
    vault.set("GOOGLE_OAUTH_CLIENT_ID", "id").set("GOOGLE_OAUTH_CLIENT_SECRET", "test");
    expect(named(await connectionRoutes(), "Google").status).toContain("through their own app");
  });

  it("names the exact vault entries each unconnected service is read from", async () => {
    // Saved under another name, a value is never found (2026-12-31).
    const routes = await connectionRoutes();
    expect(named(routes, "Google").status).toContain("GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET");
    for (const integration of BUILTIN_INTEGRATIONS) {
      const route = named(routes, integration.name);
      if (route.state === "connected" || ownsEmailConfig(integration)) continue;
      const needed = integration.auth?.type === "oauth"
        ? [integration.auth.clientId, ...(integration.auth.clientSecret ? [integration.auth.clientSecret] : [])]
        : integration.credentials.filter(isRequiredRequirement).map((c) => c.name);
      for (const name of needed) expect(route.status, integration.id).toContain(name);
    }
  });

  it("says who is signed in, and never a stored value", async () => {
    vault.set("GOOGLE_REFRESH_TOKEN", "held-value-of-the-token");
    const google = named(await connectionRoutes(), "Google");
    expect(google.state).toBe("connected");
    expect(google.status).toContain("several accounts side by side");
    // Any other sign-in still holds one, and says so.
    expect(named(await connectionRoutes(), "X").status).toContain("one account at a time");
    expect(describeConnectionOptions("Google", await connectionRoutes())).not.toContain("held-value-of-the-token");
  });

  it("lists what there is, and the ways to add more, for a service it does not know", async () => {
    const text = describeConnectionOptions("Frobnicator", await connectionRoutes());
    expect(text).toContain('Nothing built in names "Frobnicator"');
    expect(text).toContain("Shopify");
    expect(text).toContain("mcp_add_server");
  });
});
