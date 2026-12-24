// Settings → MCP servers: what each action does with the server's answer. The
// page's own scripts run in happy-dom over a faked fetch that answers in the
// shapes src/routes/mcp-servers.ts and src/routes/bridges/secrets.ts use, and
// keeps the servers' real state, so the page can be held to it.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const script = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8");
const SCRIPTS = ["shared-escape.js", "shared-api.js", "settings-mcp.js", "settings-mcp-signin.js"];

const LIST = "/api/mcp/servers";
const TRUST = "/api/mcp/servers/trust";
const ACCEPT = "/api/mcp/servers/accept-tools";
const TOGGLE = "/api/mcp/servers/toggle";
const REMOVE = "/api/mcp/servers/alpha";
const SECRETS = "/api/secrets";
const TYPED = "obviously-fake-value";
const EMPTY = "No MCP servers added yet";
const MARKUP = "<img src=x onerror=1>";
const FORM = ["mcp-new-name", "mcp-new-command", "mcp-new-args", "mcp-new-env", "mcp-new-manifest", "mcp-new-execution"];

type Row = Record<string, unknown>;
/** A refusal in place of the real answer: a status and body, a body that is not JSON, or a request that never got through. */
type Refusal = { status: number; data: unknown } | { status: number; text: string } | { fails: string };

const local = (over: Row = {}): Row => ({
  kind: "stdio", name: "alpha", command: "npx", args: ["-y", "x"], executionMode: "trusted", executionPosture: "blocked",
  manifestTrust: "unsigned", locallyTrusted: false, disabled: false, connected: false, toolCount: 0, tools: [], missingSecrets: [], ...over,
});
const changed = (): Row => ({
  kind: "remote", name: "alpha", url: "https://mcp.example.com/mcp", transport: "auto", authState: "none", connected: true,
  toolCount: 1, tools: ["read_page"], toolReview: { added: ["delete_page"], changed: [], unusable: [], listing: "abc" },
});

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

function setup(servers: Row[], refusals: Record<string, Refusal> = {}) {
  const window = new Window({ url: "http://127.0.0.1" });
  const doc = window.document;
  doc.body.innerHTML = '<div id="mcp-servers-list"></div>'
    + FORM.slice(0, 5).map((id) => `<input id="${id}"/>`).join("")
    + '<select id="mcp-new-execution"><option value=""></option><option value="sandboxed"></option><option value="trusted"></option></select>';
  const page = window as unknown as Record<string, unknown>;
  const state = { servers };
  const calls: { method: string; path: string; body: Row | null }[] = [];

  /** What the routes do when they accept. */
  const accept = (method: string, path: string, body: Row | null): unknown => {
    const row = state.servers.find((s) => s.name === body?.name);
    if (method === "GET") return { servers: state.servers, execution: { sandboxSupported: true, sandboxBackend: "bwrap" } };
    if (method === "DELETE") { state.servers = state.servers.filter((s) => s.name !== "alpha"); return { ok: true, deleted: "alpha" }; }
    if (path === LIST) state.servers = [...state.servers, local({ name: body!.name })];
    if (path === TRUST) Object.assign(row!, { locallyTrusted: body!.approved, executionPosture: body!.approved ? "trusted" : "blocked" });
    if (path === ACCEPT) row!.toolReview = null;
    if (path === TOGGLE) Object.assign(row!, { disabled: body!.disabled });
    return { ok: true, name: body!.name };
  };
  page.API = "";
  page.AUTH_TOKEN = "test";
  page.fetch = async (path: string, opts: { method?: string; body?: string } = {}) => {
    const method = opts.method ?? "GET";
    const body = opts.body ? JSON.parse(opts.body) as Row : null;
    calls.push({ method, path, body });
    const refusal = refusals[`${method} ${path}`];
    if (refusal && "fails" in refusal) throw new Error(refusal.fails);
    if (refusal && "text" in refusal) return { ok: false, status: refusal.status, json: async () => JSON.parse(refusal.text) };
    if (refusal) return { ok: refusal.status < 400, status: refusal.status, json: async () => refusal.data };
    const data = JSON.parse(JSON.stringify(accept(method, path, body)));
    return { ok: true, status: 200, json: async () => data };
  };
  const alert = vi.fn();
  page.alert = alert;
  page.confirm = vi.fn(() => true);
  const logged = vi.fn();
  page.console = { log: logged, info: logged, warn: logged, error: logged, debug: logged };
  for (const name of SCRIPTS) window.eval(script(name));

  const field = (id: string) => doc.getElementById(id) as unknown as HTMLInputElement | null;
  return {
    doc, refusals, field, logged, state,
    run: async (code: string) => { await window.eval(code); await settle(); },
    list: () => doc.getElementById("mcp-servers-list")!.textContent!,
    buttons: () => [...doc.querySelectorAll("#mcp-servers-list button")].map((b) => b.textContent),
    alerts: () => alert.mock.calls.map(([text]) => String(text)),
    sent: () => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`),
    lists: () => calls.filter((c) => c.method === "GET").length,
    body: (path: string) => calls.find((c) => c.path === path && c.method !== "GET")?.body,
  };
}

/** One row's action: how it is asked, what the row shows before it (and after a refusal), and after it worked. */
const ACTIONS = [
  { what: "approve trust", key: `POST ${TRUST}`, row: () => local(), code: "setMcpTrust('alpha',true)", body: { name: "alpha", approved: true },
    status: 404, error: "Trusted MCP server not found", told: "Failed to update local trust: ", before: "Approve trusted execution", after: "Revoke local trust" },
  { what: "revoke trust", key: `POST ${TRUST}`, row: () => local({ locallyTrusted: true, executionPosture: "trusted" }), code: "setMcpTrust('alpha',false)", body: { name: "alpha", approved: false },
    status: 403, error: "Trusted MCP approval requires an authenticated Settings action", told: "Failed to update local trust: ", before: "Revoke local trust", after: "Approve trusted execution" },
  { what: "accept changed tools", key: `POST ${ACCEPT}`, row: changed, code: "acceptMcpTools('alpha','abc')", body: { name: "alpha", listing: "abc" },
    status: 409, error: '"alpha" changed its tools again since you reviewed them; review the new list', told: "Failed to accept the tools: ", before: "Accept changed tools", after: null },
  { what: "enable", key: `POST ${TOGGLE}`, row: () => local({ disabled: true }), code: "toggleMcpServer('alpha',false)", body: { name: "alpha", disabled: false },
    status: 404, error: "Server not found", told: "Failed to enable the server: ", before: "Enable", after: "Disable" },
  { what: "disable", key: `POST ${TOGGLE}`, row: () => local(), code: "toggleMcpServer('alpha',true)", body: { name: "alpha", disabled: true },
    status: 404, error: "Server not found", told: "Failed to disable the server: ", before: "Disable", after: "Enable" },
  { what: "remove", key: `DELETE ${REMOVE}`, row: () => local(), code: "removeMcpServer('alpha')", body: null,
    status: 400, error: "Invalid server name", told: "Failed to remove the server: ", before: "Remove", after: null },
];

describe.each(ACTIONS)("$what", ({ key, row, code, body, status, error, told, before, after }) => {
  it("when the server accepts, says nothing and draws the new state", async () => {
    const p = setup([row()]);
    await p.run("loadMcpServers()");
    expect(p.buttons()).toContain(before);
    await p.run(code);
    expect(p.sent()).toEqual([key]);
    expect(p.body(key.split(" ")[1])).toEqual(body);
    expect(p.alerts()).toEqual([]);
    expect(p.lists()).toBe(2);
    expect(p.buttons()).not.toContain(before);
    if (after) expect(p.buttons()).toContain(after);
  });

  it.each<[string, Refusal, string]>([
    ["the server's reason", { status, data: { error } }, error],
    ["that no reason was given", { status, data: {} }, "no reason given"],
    ["that an answer could not be read", { status: 500, text: "Internal error" }, "the server's answer could not be read"],
    ["why the request failed", { fails: "Failed to fetch" }, "Failed to fetch"],
    ["markup in a reason as text", { status, data: { error: MARKUP } }, MARKUP],
  ])("when it is refused, tells the user %s and draws the state the server has", async (_what, refusal, reason) => {
    const p = setup([row()], { [key]: refusal });
    await p.run("loadMcpServers()");
    const drawn = p.list();
    await p.run(code);
    expect(p.alerts()).toEqual([told + reason]);
    expect(p.list()).toBe(drawn);
    expect(p.buttons()).toContain(before);
    if (after) expect(p.buttons()).not.toContain(after);
    expect(p.doc.querySelector("img")).toBeNull();
  });
});

describe("saving a server's secret", () => {
  const waiting = () => local({ disabled: true, missingSecrets: ["ALPHA_KEY"] });
  const open = async (refusals: Record<string, Refusal> = {}) => {
    const p = setup([waiting()], refusals);
    await p.run("loadMcpServers()");
    await p.run("setMcpSecret('alpha','ALPHA_KEY')");
    p.field("mcp-secret-value")!.value = TYPED;
    return p;
  };
  const save = "saveMcpSecret('alpha','ALPHA_KEY')";

  it("when the vault takes it, closes the dialog and enables the server", async () => {
    const p = await open();
    await p.run(save);
    expect(p.sent()).toEqual([`POST ${SECRETS}`, `POST ${TOGGLE}`]);
    expect(p.body(SECRETS)).toEqual({ name: "ALPHA_KEY", value: TYPED });
    expect(p.doc.getElementById("mcp-secret-modal")).toBeNull();
    expect(p.buttons()).toContain("Disable");
    expect(p.alerts()).toEqual([]);
  });

  it.each<[string, Refusal, string]>([
    ["a reason", { status: 400, data: { error: "ALPHA_KEY is a name Local Agent X keeps for its own sign-ins; pick another" } }, "ALPHA_KEY is a name Local Agent X keeps for its own sign-ins; pick another"],
    ["no reason", { status: 400, data: {} }, "no reason given"],
    ["an answer that is not JSON and repeats the value", { status: 500, text: `${TYPED} broke` }, "the server's answer could not be read"],
    ["a failed request", { fails: "Failed to fetch" }, "Failed to fetch"],
    ["markup", { status: 400, data: { error: MARKUP } }, MARKUP],
    ["a reason that repeats the value", { status: 400, data: { error: `cannot store ${TYPED}` } }, "cannot store ••••"],
  ])("when it is refused with %s, keeps what was typed, enables nothing and never shows the value", async (_what, refusal, reason) => {
    const p = await open({ [`POST ${SECRETS}`]: refusal });
    await p.run(save);
    expect(p.alerts()).toEqual(["Failed to save secret: " + reason]);
    expect(p.field("mcp-secret-value")?.value).toBe(TYPED);
    expect(p.sent()).toEqual([`POST ${SECRETS}`]);
    expect(p.state.servers[0].disabled).toBe(true);
    expect(p.buttons()).toContain("Enable");
    expect(p.doc.body.textContent).not.toContain(TYPED);
    expect(JSON.stringify(p.logged.mock.calls)).not.toContain(TYPED);
    expect(p.doc.querySelector("img")).toBeNull();
    // The same dialog saves once the vault takes it.
    delete p.refusals[`POST ${SECRETS}`];
    await p.run(save);
    expect(p.doc.getElementById("mcp-secret-modal")).toBeNull();
    expect(p.buttons()).toContain("Disable");
  });

  it("leaves a dialog opened while the save was running alone", async () => {
    const p = await open();
    await p.run(`${save}; document.getElementById('mcp-secret-modal').remove(); setMcpSecret('beta','BETA_KEY')`);
    expect(p.sent()).toEqual([`POST ${SECRETS}`, `POST ${TOGGLE}`]);
    expect(p.doc.getElementById("mcp-secret-modal")?.textContent).toContain("Set secret for beta");
  });

  it("when the secret is saved but enabling is refused, says that enabling failed and draws the server disabled", async () => {
    const p = await open({ [`POST ${TOGGLE}`]: { status: 404, data: { error: "Server not found" } } });
    await p.run(save);
    expect(p.alerts()).toEqual(["Failed to enable the server: Server not found"]);
    expect(p.buttons()).toContain("Enable");
  });
});

describe("adding a server by hand", () => {
  const fill = (p: ReturnType<typeof setup>) => {
    p.field("mcp-new-name")!.value = "beta";
    p.field("mcp-new-command")!.value = "npx";
    p.field("mcp-new-execution")!.value = "trusted";
  };

  it("when both the add and its trust are accepted, clears the form and draws it trusted", async () => {
    const p = setup([]);
    fill(p);
    await p.run("addMcpServer()");
    expect(p.sent()).toEqual([`POST ${LIST}`, `POST ${TRUST}`]);
    expect(p.alerts()).toEqual([]);
    expect(FORM.map((id) => p.field(id)!.value).join("")).toBe("");
    expect(p.buttons()).toContain("Revoke local trust");
  });

  it.each<[string, Refusal, string]>([
    ["a reason", { status: 409, data: { error: 'A server named "beta" already exists' } }, 'A server named "beta" already exists'],
    ["no reason", { status: 400, data: {} }, "no reason given"],
    ["a failed request", { fails: "Failed to fetch" }, "Failed to fetch"],
  ])("when the add is refused with %s, keeps the form and never asks for trust", async (_what, refusal, reason) => {
    const p = setup([], { [`POST ${LIST}`]: refusal });
    fill(p);
    await p.run("addMcpServer()");
    expect(p.sent()).toEqual([`POST ${LIST}`]);
    expect(p.alerts()).toEqual(["Failed to add server: " + reason]);
    expect(p.field("mcp-new-name")!.value).toBe("beta");
    expect(p.list()).toContain(EMPTY);
  });

  it.each<[string, Refusal, string]>([
    ["refused", { status: 403, data: { error: "Trusted MCP approval requires an authenticated Settings action" } }, "Trusted MCP approval requires an authenticated Settings action"],
    ["lost", { fails: "Failed to fetch" }, "Failed to fetch"],
  ])("when only its trust is %s, says it was added but is not trusted, and draws it so", async (_what, refusal, reason) => {
    const p = setup([], { [`POST ${TRUST}`]: refusal });
    fill(p);
    await p.run("addMcpServer()");
    expect(p.alerts()).toEqual(["Added beta, but failed to update local trust: " + reason]);
    expect(p.field("mcp-new-name")!.value).toBe("");
    expect(p.buttons()).toContain("Approve trusted execution");
    expect(p.buttons()).not.toContain("Revoke local trust");
  });
});

describe("listing the servers", () => {
  it("shows the empty state only for a list that is empty", async () => {
    const p = setup([]);
    await p.run("loadMcpServers()");
    expect(p.list()).toContain(EMPTY);
  });

  it.each<[string, Refusal, string]>([
    ["an error body", { status: 401, data: { error: "Unauthorized" } }, "Unauthorized"],
    ["a 500 with no reason", { status: 500, data: {} }, "no reason given"],
    ["an empty answer", { status: 200, data: null }, "no reason given"],
    ["a 500 that is not JSON", { status: 500, text: "Internal error" }, "the server's answer could not be read"],
    ["a failed request", { fails: "Failed to fetch" }, "Failed to fetch"],
    ["markup", { status: 403, data: { error: MARKUP } }, MARKUP],
  ])("shows %s as a failure with its reason, and the list once it can be read", async (_what, refusal, reason) => {
    const p = setup([local()], { [`GET ${LIST}`]: refusal });
    await p.run("loadMcpServers()");
    expect(p.list()).not.toContain(EMPTY);
    expect(p.list()).toContain("Failed to load MCP servers: " + reason);
    expect(p.doc.querySelector("img")).toBeNull();
    delete p.refusals[`GET ${LIST}`];
    await p.run("loadMcpServers()");
    expect(p.list()).toContain("alpha");
  });

  it("after an accepted change whose list cannot be read, shows neither a server nor the empty state", async () => {
    const p = setup([local()], { [`GET ${LIST}`]: { status: 500, data: { error: "Internal error" } } });
    await p.run("setMcpTrust('alpha',true)");
    expect(p.alerts()).toEqual([]);
    expect(p.buttons()).toEqual([]);
    expect(p.list()).not.toContain(EMPTY);
  });
});

describe("testing a server", () => {
  it.each([
    [{ ok: true, toolCount: 2, tools: ["a", "b"] }, "Connected — 2 tools.\n\na, b"],
    [{ ok: false, error: 'Server "alpha" not found' }, 'Test failed: Server "alpha" not found'],
    [{ error: "name required" }, "Test failed: name required"],
  ])("says what the server answered: %j", async (data, shown) => {
    const p = setup([local()], { "POST /api/mcp/servers/test": { status: 200, data } });
    await p.run("testMcpServer('alpha')");
    expect(p.alerts()).toEqual([shown]);
  });
});
