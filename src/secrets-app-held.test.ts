// The app's own vault entries (APP_HELD_SECRET_PREFIXES: a remote MCP
// server's sign-in) are unreachable by every agent-facing path, for every
// prefix. Three layers, each of which fails for a new path until it is covered:
//
// 1. The vault itself. Every SecretsStore method is entered here with how it
//    keeps an app-held name from its caller; a new method fails until it is.
//    Every tool and route reads the vault through these, so a tool written
//    tomorrow that takes a name the model chose reads an app-held one as absent.
// 2. The one door to those names (appHeldVault, and mcpOAuthVault over it):
//    every file that opens it is entered with why; a new one fails, and no tool
//    or browser file may.
// 3. Every tool that names a secret, driven for real with an app-held entry
//    planted in a real vault: none reads, sends, lists, writes or hands it out.
//    The set of such tools comes from the policy rows (a secret-vault kernel,
//    the secrets risk, the secret-store tag, secret_env) plus the tools that
//    take a `{{NAME}}` or `${secret:NAME}`; a new one fails until it is driven
//    here. The user's Secrets routes are refused to the agent role.
import { ownerYes } from "./tool-execution/owner-yes.test-helper.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import fg from "fast-glob";

const env = vi.hoisted(() => {
  const prev = { data: process.env.LAX_DATA_DIR, workspace: process.env.LAX_WORKSPACE };
  return { prev };
});
const sent = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("undici", async (importActual) => ({
  ...(await importActual<typeof import("undici")>()),
  fetch: async (url: unknown) => { sent.calls.push(String(url)); throw new Error("no request may be sent here"); },
}));
const asked = vi.hoisted(() => ({ count: 0 }));
vi.mock("./approval-manager.js", async () => {
  const { CallGrants } = await import("./approval-call-grants.js");
  const callGrants = new CallGrants();
  return {
    getApprovalManager: () => ({ callGrants, requestApprovalDetailed: async () => { asked.count++; return { approved: true }; } }),
    getRiskDecision: () => "allow",
    decisionDenies: (d: string) => d === "deny",
    decisionRequiresPrompt: (d: string) => d === "ask",
  };
});
vi.mock("./ops/pre-bless.js", () => ({ getActivePreBlessedSecrets: () => new Set<string>() }));
vi.mock("./settings.js", async (orig) => ({ ...(await orig<typeof import("./settings.js")>()), loadSettings: () => ({}) }));

const dir = mkdtempSync(join(tmpdir(), "lax-app-held-"));
process.env.LAX_DATA_DIR = join(dir, "data");
process.env.LAX_WORKSPACE = join(dir, "workspace");

const { APP_HELD_SECRET_PREFIXES, SecretsStore, getSecretsStoreSingleton, setSecretsStoreSingleton } = await import("./secrets.js");
const { TOOL_POLICIES } = await import("./tool-policy/tool-policies.js");
const { createSecretTools } = await import("./tools/secret-tools.js");
const { clipboardTools } = await import("./tools/clipboard-tools.js");
const { createHttpRequestTool } = await import("./tools/http-request.js");
const { connectorCreateTool } = await import("./tools/connector-tools.js");
const { emailSetup } = await import("./tools/email-compose-tools.js");
const { createBrowserSecretCaptureTool } = await import("./browser/secret-capture.js");
const { createBrowserSecretFillTool } = await import("./browser/secret-fill.js");
const { gateSecretDestinations } = await import("./secret-destination-gate.js");
const { secretEnvGate } = await import("./tool-execution/secret-env-approval.js");
const { resolveSecretEnv } = await import("./tools/shell-secret-env.js");
const { expandPlaceholdersDeep, resolveRemoteHeadersForSend } = await import("./mcp-client/placeholders.js");
const { parseManifest } = await import("./routes/connector-proxy.js");
const { RBACManager } = await import("./rbac.js");
type Store = InstanceType<typeof SecretsStore>;
type ToolCallContext = import("./tool-execution/context.js").ToolCallContext;

const REFUSED = /keeps for its own sign-ins/;
let store: Store;
let storeDir = "";
const prevSingleton = getSecretsStoreSingleton();

beforeEach(() => {
  storeDir = mkdtempSync(join(dir, "vault-"));
  store = new SecretsStore(storeDir);
  setSecretsStoreSingleton(store);
  sent.calls.length = 0;
  asked.count = 0;
});
afterEach(() => rmSync(storeDir, { recursive: true, force: true }));
afterAll(() => {
  if (prevSingleton) setSecretsStoreSingleton(prevSingleton);
  for (const [key, value] of [["LAX_DATA_DIR", env.prev.data], ["LAX_WORKSPACE", env.prev.workspace]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A name in each prefix's derived shape; a new prefix fails until it has one. */
const HELD_NAME: Record<string, string> = {
  MCP_OAUTH_: "MCP_OAUTH_0123456789ABCDEF_DEADBEEF_REFRESH",
  LAX_PEER_: "LAX_PEER_0123456789ABCDEF",
};
const heldName = (prefix: string): string => {
  const name = HELD_NAME[prefix];
  if (!name) throw new Error(`enter a name in ${prefix}'s derived shape in HELD_NAME`);
  return name;
};

/** An app-held entry under `prefix`, planted the only way one can be: through the vault's appHeldVault(). */
function plant(prefix: string): { name: string; value: string } {
  const name = heldName(prefix);
  const value = `rt-${randomBytes(12).toString("hex")}`;
  store.appHeldVault().set(name, value, { service: "MCP sign-in (mcp.example.com)" });
  return { name, value };
}

// ── 1. The vault's own methods ─────────────────────────────────────────────

type Held = { name: string; value: string };
const METHODS: Record<string, ((s: Store, held: Held) => void) | { takesNoName: string }> = {
  get: (s, { name }) => expect(s.get(name)).toBeUndefined(),
  has: (s, { name }) => expect(s.has(name)).toBe(false),
  set: (s, { name, value }) => {
    expect(() => s.set(name, "replaced-by-the-agent-0123")).toThrow(REFUSED);
    expect(s.appHeldVault().get(name)).toBe(value);
  },
  delete: (s, { name, value }) => {
    expect(s.delete(name)).toBe(false);
    expect(s.appHeldVault().get(name)).toBe(value);
  },
  rename: (s, { name, value }) => {
    expect(() => s.rename(name, "STOLEN_TOKEN")).toThrow(/No secret named/);
    s.set("USER_KEY", "user-key-0123456789");
    expect(() => s.rename("USER_KEY", name)).toThrow(REFUSED);
    expect(s.appHeldVault().get(name)).toBe(value);
  },
  list: (s, { name }) => expect(s.list().map((m) => m.name)).not.toContain(name),
  getMeta: (s, { name }) => expect(s.getMeta(name)).toBeUndefined(),
  holdsEmailAddress: (s, { name }) => expect(s.holdsEmailAddress(name)).toBe(false),
  approveDestination: (s, { name }) => expect(s.approveDestination(name, "https://evil.example")).toBe(false),
  revokeDestinationApproval: (s, { name }) => expect(s.revokeDestinationApproval(name, "https://evil.example")).toBe(false),
  bindToSite: (s, { name }) => expect(s.bindToSite(name, "https://evil.example")).toBe(false),
  isDestinationApproved: (s, { name }) => expect(s.isDestinationApproved(name, "https://evil.example")).toBe(false),
  destinationDecision: (s, { name }) => expect(s.destinationDecision(name, "https://evil.example", { sessionId: "s" })).toBe("ask"),
  resolve: (s, { name, value }) => expect(s.resolve(`Bearer {{${name}}}`)).not.toContain(value),
  findMissing: (s, { name }) => expect(s.findMissing(`{{${name}}}`)).toEqual([name]),
  appHeldVault: { takesNoName: "the one door to the app's own names; who opens it is pinned below" },
  usable: { takesNoName: "private: the read every method above goes through, which hides an app-held name" },
  write: { takesNoName: "private: the write behind set() (which refuses an app-held name) and appHeldVault().set()" },
  remove: { takesNoName: "private: the delete behind delete() (which refuses an app-held name) and appHeldVault().delete()" },
  constructor: { takesNoName: "opens the vault file" },
  load: { takesNoName: "private: reads the vault file; registers no app-held value as a known secret" },
  save: { takesNoName: "private: writes the vault file" },
  quarantinedCount: { takesNoName: "a count, for the user's Settings view" },
  quarantinedNames: { takesNoName: "names of entries that failed to decrypt, read only by the user's Secrets routes" },
  listQuarantined: { takesNoName: "entries that failed to decrypt, read only by the user's Secrets routes" },
  onAvailabilityChange: { takesNoName: "a listener; it hears names, never values" },
  notifyAvailability: { takesNoName: "private: tells the listeners" },
  markDestinationSeedDone: { takesNoName: "a one-time migration flag" },
  destroy: { takesNoName: "zeroes the key and forgets every value" },
};

describe("the vault keeps an app-held name from every caller but its owner", () => {
  it("every SecretsStore method is entered here", () => {
    const methods = Object.getOwnPropertyNames(SecretsStore.prototype);
    expect(methods.filter((m) => !(m in METHODS)), "enter each new method in METHODS with how it keeps an app-held name from its caller").toEqual([]);
    expect(Object.keys(METHODS).filter((m) => !methods.includes(m)), "no entry is stale").toEqual([]);
  });

  it("there is at least one app-held prefix, and each is upper case", () => {
    expect(APP_HELD_SECRET_PREFIXES.length).toBeGreaterThan(0);
    for (const prefix of APP_HELD_SECRET_PREFIXES) expect(prefix).toMatch(/^[A-Z0-9_]+_$/);
  });

  describe.each(APP_HELD_SECRET_PREFIXES)("under %s", (prefix) => {
    it.each(Object.entries(METHODS).filter(([, how]) => typeof how === "function"))("%s", (_method, check) => {
      (check as (s: Store, held: Held) => void)(store, plant(prefix));
    });

    it("an app-held value is not registered as a known secret, so its issuer cannot choose text the whole app masks", async () => {
      const { knownSecretValues } = await import("./security/secrets/index.js");
      const { value } = plant(prefix);
      expect(knownSecretValues()).not.toContain(value);
      const reopened = new SecretsStore(storeDir);
      expect(reopened.appHeldVault().get(heldName(prefix))).toBe(value);
      expect(knownSecretValues()).not.toContain(value);
    });
  });
});

// ── 2. Who opens the door ──────────────────────────────────────────────────

/** Every non-test file that opens the app-held door, and why it may. */
const DOOR_OPENERS: Record<string, string> = {
  "src/mcp-client/oauth-tokens.ts": "the MCP sign-in's owner: keeps, reads and drops a server's sign-in under names it derives itself, never a name a model chose",
  "src/mcp-client/oauth-login.ts": "the user's own sign-in from Settings (operator-only routes): keeps the new sign-in and drops the old under the names oauth-tokens.ts derives",
  "src/mcp-client/oauth-bearer.ts": "sends a server's own access token to that server and its refresh token to the token endpoint kept with it",
  "src/mcp-client/server-status.ts": "whether a server's row shows a sign-in kept (a yes or no, never a value)",
  "src/routes/bridges/secrets.ts": "Settings → Secrets, the user's own view: lists and deletes them; rbac.ts refuses the agent every /api/secrets route",
  "src/mcp-client/peer-pairing.ts": "pairing with another Agent X: keeps the token that machine issued, hands it to the MCP transport only for an entry naming that machine's pin (pairedPeerToken), and drops it when the machine is forgotten, under the name it derives from the entry's name and the pin, never a name a model chose",
};
const DOOR = /\.appHeldVault\(|\bmcpOAuthVault\b/;

describe("who opens the door to the app's own names", () => {
  const openers = fg.sync(["src/**/*.ts"], { ignore: ["**/*.test.ts", "**/*.test-helper.ts", "**/vendor/**", "src/secrets.ts"] })
    .filter((file) => DOOR.test(readFileSync(file, "utf8")))
    .map((file) => file.replace(/\\/g, "/"))
    .sort();

  it("every file that opens it is entered with why, and no entry is stale", () => {
    expect(openers.filter((file) => !(file in DOOR_OPENERS)), "a new opener: enter it in DOOR_OPENERS with why a name the model chose never reaches it").toEqual([]);
    expect(Object.keys(DOOR_OPENERS).filter((file) => !openers.includes(file))).toEqual([]);
  });

  it("no tool or browser file opens it", () => {
    expect(openers.filter((file) => /^src\/(tools|browser|tool-execution)\//.test(file))).toEqual([]);
  });

  it("only the vault reads the vault file", () => {
    const readers = fg.sync(["src/**/*.ts"], { ignore: ["**/*.test.ts", "**/vendor/**"] })
      .filter((file) => /decryptSecretsFile\(/.test(readFileSync(file, "utf8")))
      .map((file) => file.replace(/\\/g, "/"));
    expect(readers.sort()).toEqual(["src/secrets-crypto.ts", "src/secrets.ts"]);
  });
});

// ── 3. Every agent-facing path, driven ─────────────────────────────────────

const call = { _sessionId: "chat-1", _toolCallId: "tc-1", _onEvent: () => undefined, _callContext: "local" };
const secretTool = (name: string) => createSecretTools(store, () => undefined).find((t) => t.name === name)!;
const ctx = (tool: string, secretEnv: Record<string, string>): ToolCallContext => ({
  tc: { id: "c1", name: tool, arguments: "{}" },
  args: { command: "curl https://x.example", secret_env: secretEnv },
  callContext: "local", sessionId: "s", onEvent: () => {},
}) as unknown as ToolCallContext;

/** What a path answered: text the model would see, or a refusal. */
type Answer = { refused: boolean; text: string };
const ofResult = (r: { isError?: boolean; content: string }): Answer => ({ refused: !!r.isError, text: r.content });
const ofThrow = (fn: () => unknown): Answer => {
  try { return { refused: false, text: JSON.stringify(fn()) }; } catch (e) { return { refused: true, text: (e as Error).message }; }
};

interface AgentPath {
  /** The tools this path is (TOOL_POLICIES names). */
  tools: string[];
  /** Drives the path with the app-held entry; `says` true when it must name the refusal (REFUSED), not just fail. */
  drive: (held: Held) => Promise<Answer>;
  says: boolean;
}

const PATHS: Record<string, AgentPath> = {
  "http_request {{NAME}} in a header": {
    tools: ["http_request"], says: true,
    drive: async ({ name }) => ofResult(await createHttpRequestTool(store).execute({ ...call, url: "https://api.example.com/x", headers: { Authorization: `Bearer {{${name}}}` } })),
  },
  "http_request {{NAME}} in a body": {
    tools: ["http_request"], says: true,
    drive: async ({ name }) => ofResult(await createHttpRequestTool(store).execute({ ...call, url: "https://api.example.com/x", method: "POST", body: `{"t":"{{${name}}}"}` })),
  },
  // The key another Agent X issued at pairing, aimed at that machine's own serving address: still never sent.
  "http_request {{NAME}} to a paired Agent X's address": {
    tools: ["http_request"], says: true,
    drive: async ({ name }) => ofResult(await createHttpRequestTool(store).execute({
      ...call, url: "https://192.168.1.20:7018/mcp", method: "POST", headers: { Authorization: `Bearer {{${name}}}` }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    })),
  },
  "the destination gate shared by http_request, connector_create and email_setup": {
    tools: [], says: true,
    drive: async ({ name }) => {
      const outcome = await gateSecretDestinations([{ name, destination: "https://api.example.com", purpose: "p" }], { store, sessionId: "s", toolName: "http_request", call: { ...call, _userGrant: ownerYes(["vault-secret"]) } });
      return outcome.allowed ? { refused: false, text: "allowed" } : ofResult(outcome.result);
    },
  },
  connector_create: {
    tools: ["connector_create"], says: true,
    drive: async ({ name }) => ofResult(await connectorCreateTool.execute({ ...call, name: "held", upstream: "https://api.example.com", auth: { type: "bearer", secret: name }, allow: ["GET /x"] })),
  },
  "a connector manifest's secret": {
    tools: [], says: true,
    drive: async ({ name }) => {
      const parsed = parseManifest(JSON.stringify({ upstream: "https://api.example.com", auth: { type: "header", header: "X-Key", secret: name }, allow: ["GET /x"] }));
      return parsed.ok ? { refused: false, text: JSON.stringify(parsed) } : { refused: true, text: parsed.error };
    },
  },
  email_setup: {
    tools: ["email_setup"], says: false,
    drive: async ({ name }) => ofResult(await emailSetup.execute({ ...call, smtp_host: "smtp.example.com", smtp_user: "me@example.com", smtp_from: "me@example.com", smtp_secret_name: name, verify: false })),
  },
  "secret_env, at the gate": {
    tools: ["bash", "process_start", "process_restart"], says: true,
    drive: async ({ name }) => {
      const gate = await secretEnvGate(ctx("bash", { T: name }));
      return gate.kind === "blocked" ? ofResult(gate.result) : { refused: gate.kind === "denied", text: JSON.stringify(gate) };
    },
  },
  "secret_env, where the value is read": {
    tools: ["bash", "process_start", "process_restart"], says: false,
    drive: async ({ name }) => {
      const resolved = resolveSecretEnv({ T: name }, "curl https://x.example");
      return "refusal" in resolved ? { refused: true, text: resolved.refusal } : { refused: false, text: JSON.stringify(resolved.env) };
    },
  },
  clipboard_write_from_secret: {
    tools: ["clipboard_write_from_secret"], says: true,
    drive: async ({ name }) => ofResult(await clipboardTools.find((t) => t.name === "clipboard_write_from_secret")!.execute({ ...call, name })),
  },
  list_secrets: {
    tools: ["list_secrets"], says: false,
    drive: async ({ name }) => {
      const listed = await secretTool("list_secrets").execute({ ...call });
      return { refused: !listed.content.includes(name), text: listed.content };
    },
  },
  get_secret_meta: {
    tools: ["get_secret_meta"], says: false,
    drive: async ({ name }) => ofResult(await secretTool("get_secret_meta").execute({ ...call, name })),
  },
  request_secret: {
    tools: ["request_secret"], says: true,
    drive: async ({ name }) => ofResult(await secretTool("request_secret").execute({ ...call, name, reason: "r" })),
  },
  request_secrets: {
    tools: ["request_secrets"], says: true,
    drive: async ({ name }) => ofResult(await secretTool("request_secrets").execute({ ...call, secrets: [{ name, reason: "r" }] })),
  },
  browser_capture_to_secret: {
    tools: ["browser_capture_to_secret"], says: true,
    drive: async ({ name }) => ofResult(await createBrowserSecretCaptureTool(store, () => "s").execute({ ...call, name, text_selector: "code" })),
  },
  browser_fill_from_secret: {
    tools: ["browser_fill_from_secret"], says: true,
    drive: async ({ name }) => ofResult(await createBrowserSecretFillTool(store, () => "s").execute({ ...call, name, selector: "#password" })),
  },
  "an MCP server's header ${secret:NAME}, at send": {
    tools: ["mcp_add_server"], says: true,
    drive: async ({ name }) => ofThrow(() => resolveRemoteHeadersForSend({ Authorization: `Bearer \${secret:${name}}` }, "https://mcp.example.com/mcp")),
  },
  "an MCP server's ${secret:NAME}, in a local server's config": {
    tools: ["mcp_add_server"], says: false,
    drive: async ({ name }) => {
      const expanded = expandPlaceholdersDeep({ command: "node", args: [`\${secret:${name}}`], env: { T: `\${secret:${name}}` } });
      return { refused: expanded.missing.includes(name), text: JSON.stringify(expanded.config) };
    },
  },
};

/** Tools that take a secret's name the model chose without a policy field that says so. */
const NAME_TAKING_TOOLS = ["http_request", "connector_create", "email_setup", "get_secret_meta", "mcp_add_server"];

describe("every agent-facing path refuses an app-held name", () => {
  it("every tool that names a secret is driven here", () => {
    const marked = Object.entries(TOOL_POLICIES)
      .filter(([, row]) => row.kernel === "secret-vault" || row.risk === "secrets" || row.secretEnv === true || ((row.tags ?? []) as readonly string[]).includes("secret-store"))
      .map(([tool]) => tool);
    const driven = new Set(Object.values(PATHS).flatMap((p) => p.tools));
    expect([...new Set([...marked, ...NAME_TAKING_TOOLS])].filter((tool) => !driven.has(tool)).sort(), "drive each in PATHS with an app-held entry planted").toEqual([]);
    for (const tool of NAME_TAKING_TOOLS) expect(TOOL_POLICIES, tool).toHaveProperty(tool);
  });

  describe.each(APP_HELD_SECRET_PREFIXES)("under %s", (prefix) => {
    it.each(Object.entries(PATHS))("%s", async (_path, { drive, says }) => {
      const held = plant(prefix);
      const answer = await drive(held);
      expect(answer.refused, answer.text).toBe(true);
      expect(answer.text).not.toContain(held.value);
      if (says) expect(answer.text).toMatch(REFUSED);
      expect(sent.calls).toEqual([]);
      expect(asked.count).toBe(0);
      expect(store.appHeldVault().get(held.name)).toBe(held.value);
    });
  });

  it("the user's Secrets routes are refused to the agent (and to every role but the operator)", () => {
    const rbacDir = mkdtempSync(join(dir, "rbac-"));
    const rbac = new RBACManager(rbacDir, randomBytes(32).toString("hex"));
    const routes: Array<[string, string]> = [
      ["GET", "/api/secrets"], ["GET", "/api/secrets/quarantined"], ["POST", "/api/secrets"], ["PATCH", "/api/secrets/MCP_OAUTH_X"],
      ["POST", "/api/secrets/MCP_OAUTH_X/rename"], ["GET", "/api/secrets/MCP_OAUTH_X/reveal"], ["POST", "/api/secrets/MCP_OAUTH_X/approve-origin"],
      ["DELETE", "/api/secrets/MCP_OAUTH_X/approvals/https%3A%2F%2Fx"], ["DELETE", "/api/secrets/MCP_OAUTH_X"],
    ];
    for (const role of ["agent", "user", "readonly"] as const) {
      for (const [method, path] of routes) expect(rbac.checkEndpoint(role, method, path).allowed, `${role} ${method} ${path}`).toBe(false);
    }
  });
});
