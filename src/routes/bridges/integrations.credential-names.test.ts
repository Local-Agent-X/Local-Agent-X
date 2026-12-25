// The names an integration's credentials are kept under in the vault: only the
// ones POST /api/secrets could have saved, checked when the integration is
// added and again when it is set up (one saved before the check is still in
// integrations.json).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILTIN_INTEGRATIONS } from "../../integrations/builtins/index.js";
import { IntegrationRegistry } from "../../integrations/index.js";
import { handleIntegrationsRoutes } from "./integrations.js";

type RouteArgs = Parameters<typeof handleIntegrationsRoutes>;

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "lax-credential-names-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function server(saved?: unknown[]) {
  if (saved) writeFileSync(join(dataDir, "integrations.json"), JSON.stringify(saved));
  const vault = new Map<string, string>();
  const secretsStore = {
    has: (name: string) => vault.has(name),
    set: vi.fn((name: string, value: string) => { vault.set(name, value); }),
  };
  const integrations = new IntegrationRegistry(dataDir, secretsStore);
  const post = async (path: string, body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
    const res = {
      statusCode: 0,
      body: "",
      setHeader() {},
      writeHead(status: number) { res.statusCode = status; return res; },
      end(chunk?: string) { if (chunk) res.body = chunk; return res; },
    };
    await handleIntegrationsRoutes(
      "POST", new URL(`http://127.0.0.1${path}`),
      req as unknown as RouteArgs[2], res as unknown as RouteArgs[3], { integrations, secretsStore } as unknown as RouteArgs[4], "agent",
    );
    return { status: res.statusCode, data: JSON.parse(res.body) as { error?: string } };
  };
  return { vault, secretsStore, integrations, post };
}

const ACME = { id: "acme", name: "Acme", baseUrl: "https://api.github.com" };

const REFUSED: Array<[string, string]> = [
  ["a quote and script", "ACME_KEY');planted('"],
  ["markup", "<IMG SRC=X>"],
  ["lower case", "acme_key"],
  ["a hyphen", "MY-CRM_API_KEY"],
  ["a space around it", " ACME_KEY"],
  ["a trailing line break", "ACME_KEY\n"],
  ["a name the app keeps for its own sign-ins", "LAX_PEER_0123456789ABCDEF"],
];

describe("adding an integration", () => {
  it.each(REFUSED)("refuses a credential name with %s, wherever it is declared", async (_label, name) => {
    const { integrations, post } = server();
    for (const declared of [
      { credentials: [{ name }] },
      { credentials: [{ name: "ACME_KEY" }, { name }] },
      { credentials: [{ name, secret: false }] },
      { secretName: name },
      { credentials: [{ name: "ACME_KEY" }], secretName: name },
    ]) {
      const { status, data } = await post("/api/integrations", { ...ACME, ...declared });
      expect(status, JSON.stringify(declared)).toBe(400);
      expect(data.error).toContain("name");
      expect(integrations.get("acme")).toBeUndefined();
    }
  });

  it.each([["a number", 7], ["a list", ["ACME_KEY');planted('"]], ["nothing", undefined]])("refuses a credential whose name is %s", async (_label, name) => {
    const { integrations, post } = server();
    expect((await post("/api/integrations", { ...ACME, credentials: [{ name }] })).status).toBe(400);
    expect(integrations.get("acme")).toBeUndefined();
  });

  it("says which name was refused and the form it must have", async () => {
    const { data } = await server().post("/api/integrations", { ...ACME, secretName: "MY-CRM_API_KEY" });
    expect(data.error).toContain('"MY-CRM_API_KEY"');
    expect(data.error).toContain("MY_CRM_API_KEY");
  });

  it.each([
    ["a credential list", { credentials: [{ name: "ACME_KEY" }, { name: "ACME_HOST_2", secret: false }] }, "ACME_KEY"],
    ["a secret name alone, as the Settings form sends", { secretName: "ACME_API_KEY" }, "ACME_API_KEY"],
    ["the name that form gives the key of my-crm", { id: "my-crm", secretName: "MY_CRM_API_KEY" }, "MY_CRM_API_KEY"],
    ["no credentials", {}, ""],
    ["an empty secret name", { secretName: "" }, ""],
  ])("takes %s", async (_label, declared, secretName) => {
    const { integrations, post } = server();
    const body = { ...ACME, ...declared };
    expect((await post("/api/integrations", body)).status).toBe(200);
    expect(integrations.get(body.id)?.secretName).toBe(secretName);
  });

  it.each(BUILTIN_INTEGRATIONS.map((d) => [d.id, d.credentials] as const))("the names built-in %s uses all pass", async (_id, credentials) => {
    expect(await server().post("/api/integrations", { ...ACME, credentials })).toEqual({ status: 200, data: { ok: true, id: "acme" } });
  });
});

describe("setting up an integration", () => {
  it.each(REFUSED)("stores nothing for one saved earlier whose credential name has %s", async (_label, name) => {
    const { secretsStore, integrations, post } = server([
      { ...ACME, enabled: true, installed: false, endpoints: [], credentials: [{ name: "ACME_KEY" }, { name }] },
    ]);
    expect(integrations.get("acme")?.credentials).toHaveLength(2);
    const { status, data } = await post("/api/integrations/install", { id: "acme", secretValues: { ACME_KEY: "v", [name]: "v" } });
    expect(status).toBe(400);
    expect(data.error).toContain("name");
    expect(secretsStore.set).not.toHaveBeenCalled();
    expect(integrations.get("acme")?.installed).toBe(false);
  });

  it("stores a good one under exactly the name it declares", async () => {
    const { vault, integrations, post } = server();
    await post("/api/integrations", { ...ACME, credentials: [{ name: "ACME_KEY" }] });
    expect((await post("/api/integrations/install", { id: "acme", secretValues: { ACME_KEY: "v" } })).status).toBe(200);
    expect([...vault]).toEqual([["ACME_KEY", "v"]]);
    expect(integrations.get("acme")?.installed).toBe(true);
  });
});
