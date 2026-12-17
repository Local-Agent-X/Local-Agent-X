// Settings → Tools & Integrations → MCP servers, as the page draws it: the
// real tab markup from app.html, the real scripts and the real catalog
// (src/mcp-client/catalog.ts), with the server's answers faked. The catalog
// replaces the old hard-coded quick-add list; an entry is added by its
// catalogId alone, a token goes into the vault and mcp.json only ever names
// it, and strict web access is shown, never loosened.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { MCP_SERVER_CATALOG } from "../src/mcp-client/catalog.js";
import { handleSecretsRoutes } from "../src/routes/bridges/secrets.js";
import { isAppHeldSecretName } from "../src/secrets.js";

const html = readFileSync(join(process.cwd(), "public", "app.html"), "utf-8");
const tab = html.slice(html.indexOf('<div id="stab-integrations"'), html.indexOf("<!-- Agent Sync -->"));
const script = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8");
const SCRIPTS = ["settings-catalog.js", "settings-mcp.js", "settings-mcp-signin.js", "settings-mcp-catalog.js", "settings-mcp-remote.js"];
const TOKEN = "ghp_live_token_value_1234567890";

interface Faked {
  servers?: Record<string, unknown>[];
  hostsToAllow?: Record<string, string[]>;
  secrets?: string[];
  /** The add route's refusal, when it refuses. */
  refuseAdd?: string;
  /** GET /api/secrets fails. */
  vaultDown?: boolean;
  sandboxSupported?: boolean;
  /** The app's own entries in the vault (an MCP server's sign-in), listed by GET /api/secrets too. */
  appHeld?: string[];
}

/** GET /api/secrets as the route answers it for this vault, in the shape fetch() resolves to. */
async function vaultList(names: string[], appHeld: string[]) {
  const headers = new Map<string, string>();
  let body = "";
  const res = {
    setHeader: (name: string, value: string) => { headers.set(name.toLowerCase(), value); },
    writeHead: () => res,
    end: (chunk?: string) => { body = chunk ?? ""; return res; },
  };
  const secretsStore = {
    list: () => names.map((name) => ({ name })),
    listQuarantined: () => [],
    appHeldVault: () => ({ list: () => appHeld.map((name) => ({ name })) }),
  };
  type Args = Parameters<typeof handleSecretsRoutes>;
  const req = { headers: {} } as unknown as Args[2];
  await handleSecretsRoutes("GET", new URL("http://127.0.0.1/api/secrets"), req, res as unknown as Args[3], { secretsStore } as unknown as Args[4], "operator");
  return { ok: true, headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null }, json: async () => JSON.parse(body) };
}

async function setup(faked: Faked = {}) {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = tab;
  const runtime = window as unknown as Record<string, unknown>;
  const state = { servers: faked.servers ?? [], secrets: faked.secrets ?? [] };
  const posted: { path: string; body: Record<string, unknown> }[] = [];
  runtime.apiJson = vi.fn(async (path: string) => {
    if (path === "/api/mcp/servers") return { servers: state.servers, execution: { sandboxSupported: faked.sandboxSupported ?? true, sandboxBackend: "bwrap" } };
    if (path === "/api/mcp/catalog") return JSON.parse(JSON.stringify({ entries: MCP_SERVER_CATALOG, hostsToAllow: faked.hostsToAllow ?? {} }));
    return {};
  });
  // GET /api/secrets is answered by the real route over a faked vault, so the
  // page reads the app-held shapes exactly as the server sends them.
  runtime.apiFetch = vi.fn(async (path: string) => {
    if (path !== "/api/secrets" || faked.vaultDown) throw new Error("HTTP 500");
    return vaultList(state.secrets, faked.appHeld ?? []);
  });
  runtime.apiPost = vi.fn(async (path: string, body: Record<string, unknown>) => {
    posted.push({ path, body });
    if (path === "/api/mcp/servers" && faked.refuseAdd) return { error: faked.refuseAdd };
    if (path === "/api/mcp/servers") {
      const entry = MCP_SERVER_CATALOG.find((e) => e.id === body.catalogId);
      const url = entry?.kind === "remote" ? entry.url : body.url;
      state.servers = [...state.servers, { kind: url ? "remote" : "stdio", name: body.name, url, transport: "auto", authState: entry?.kind === "remote" && entry.auth === "oauth" ? "needs-sign-in" : "none", connected: false }];
    }
    return { ok: true };
  });
  runtime.esc = (value: unknown) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  runtime.alert = vi.fn();
  runtime.confirm = vi.fn(() => true);
  for (const name of SCRIPTS) window.eval(script(name));
  await (window.eval("loadMcpServers()") as Promise<void>);
  const doc = window.document;
  const entry = (id: string) => doc.querySelector(`[data-mcp-entry-row="${id}"]`) as unknown as HTMLElement | null;
  // happy-dom runs no inline handler: run the element's own onclick text with the element as `this`.
  const click = async (el: Element | null) => {
    expect(el).not.toBeNull();
    el!.setAttribute("data-test-clicked", "");
    window.eval(`(function () { ${el!.getAttribute("onclick")} }).call(document.querySelector("[data-test-clicked]"))`);
    el!.removeAttribute("data-test-clicked");
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  const input = (id: string, value: string) => { (doc.getElementById(id) as unknown as HTMLInputElement).value = value; };
  return { window, doc, posted, state, entry, click, input };
}

describe("the MCP catalog in Settings", () => {
  it("lists every catalog server with its description, sign-in kind and docs link, the services' own first", async () => {
    const { doc, entry } = await setup();
    const ids = [...doc.querySelectorAll("#mcp-catalog-grid [data-mcp-entry-row]")].map((r) => (r as unknown as HTMLElement).dataset.mcpEntryRow);
    const official = MCP_SERVER_CATALOG.filter((e) => e.tier === "official").map((e) => e.id);
    expect(ids).toEqual([...official, ...MCP_SERVER_CATALOG.filter((e) => e.tier !== "official").map((e) => e.id)]);
    for (const e of MCP_SERVER_CATALOG) {
      const row = entry(e.id)!;
      expect(row.querySelector(".cat-row-name")?.textContent).toBe(e.label);
      expect(row.querySelector(".cat-row-desc")?.textContent).toBe(e.description);
      expect(row.querySelector(`a[href="${e.docsUrl}"]`)?.getAttribute("rel")).toBe("noopener");
      expect(row.querySelector(".mcp-entry-btn")?.textContent).toBe("Add");
    }
    const kind = (id: string) => entry(id)!.querySelector(".mcp-signin-kind")?.textContent;
    expect(kind("linear")).toBe("Sign in");
    expect(kind("github")).toBe("Token");
    expect(kind("reference-puppeteer")).toBe("No sign-in");
    // The catalog sits with the servers, before the add-by-hand form.
    const block = doc.getElementById("mcp-catalog-entries")!;
    expect(block.previousElementSibling?.id).toBe("mcp-servers-list");
  });

  it("replaces the hard-coded quick-add list, deprecated Slack server included", () => {
    const js = script("settings-mcp.js");
    expect(js).not.toContain("MCP_CATALOG");
    expect(js).not.toContain("prefillMcpServer");
    expect(SCRIPTS.map(script).join("\n")).not.toContain("server-slack");
  });

  it("adds an OAuth server in one click by its catalogId, then offers Sign in on its row", async () => {
    const { posted, entry, click, doc } = await setup();
    await click(entry("linear")!.querySelector(".mcp-entry-btn"));
    expect(posted).toEqual([{ path: "/api/mcp/servers", body: { name: "linear", catalogId: "linear" } }]);
    const row = entry("linear")!;
    expect(row.querySelector(".cat-state")?.textContent).toBe("Added");
    const signIn = row.querySelector('[onclick^="signInMcpServer"]') as unknown as HTMLElement;
    expect(signIn.textContent).toBe("Sign in");
    expect(signIn.dataset.mcpServer).toBe("linear");
    expect(row.querySelector(".mcp-entry-result")?.textContent).toBe("Added as linear. Press Sign in to finish.");
    // The added server's own row offers it too.
    expect(doc.querySelector("#mcp-servers-list")?.innerHTML).toContain("signInMcpServer('linear')");
  });

  it("adds a token entry naming its secret, then saves the token into the vault, never into the entry", async () => {
    const { posted, entry, click, input } = await setup();
    await click(entry("github")!.querySelector(".mcp-entry-btn"));
    expect(posted).toEqual([]);
    expect(entry("github")!.querySelector(".mcp-entry-token")?.textContent).toContain("Authorization: Bearer ${secret:GITHUB_TOKEN}");
    input("mcp-entry-token-value", TOKEN);
    await click(entry("github")!.querySelector('.mcp-entry-token .cat-btn.primary'));
    expect(posted).toEqual([
      { path: "/api/mcp/servers", body: { name: "github", catalogId: "github" } },
      { path: "/api/secrets", body: { name: "GITHUB_TOKEN", value: TOKEN, service: "GitHub", url: "https://api.githubcopilot.com/mcp/" } },
      // The server reloads, so it connects with the token just saved.
      { path: "/api/mcp/servers/toggle", body: { name: "github", disabled: false } },
    ]);
    // The token went to the vault alone; nothing that configures a server carries it.
    expect(JSON.stringify(posted.filter((p) => p.path !== "/api/secrets"))).not.toContain(TOKEN);
    expect(entry("github")!.querySelector(".cat-state")?.textContent).toBe("Added");
  });

  it("writes nothing to the vault when the route refuses the add", async () => {
    const { posted, entry, click, input } = await setup({ refuseAdd: "A server named \"github\" already exists" });
    await click(entry("github")!.querySelector(".mcp-entry-btn"));
    input("mcp-entry-token-value", TOKEN);
    await click(entry("github")!.querySelector('.mcp-entry-token .cat-btn.primary'));
    expect(posted).toEqual([{ path: "/api/mcp/servers", body: { name: "github", catalogId: "github" } }]);
    expect(entry("github")!.querySelector(".mcp-entry-result.bad")?.textContent).toBe("Not added: A server named \"github\" already exists");
  });

  it("replaces a saved token only on confirm, keeping its own site and label, and approves it for the address", async () => {
    const { posted, entry, click, input, window } = await setup({ secrets: ["GITHUB_TOKEN"] });
    await click(entry("github")!.querySelector(".mcp-entry-btn"));
    input("mcp-entry-token-value", TOKEN);
    await click(entry("github")!.querySelector('.mcp-entry-token .cat-btn.primary'));
    expect((window as unknown as { confirm: ReturnType<typeof vi.fn> }).confirm).toHaveBeenCalledWith(expect.stringContaining("Replace the saved GITHUB_TOKEN?"));
    expect(posted).toEqual([
      { path: "/api/mcp/servers", body: { name: "github", catalogId: "github" } },
      { path: "/api/secrets", body: { name: "GITHUB_TOKEN", value: TOKEN } },
      { path: "/api/secrets/GITHUB_TOKEN/approve-origin", body: { origin: "https://api.githubcopilot.com/mcp/" } },
      { path: "/api/mcp/servers/toggle", body: { name: "github", disabled: false } },
    ]);
  });

  it("saves no token when the vault cannot be read, since a saved one of that name would be replaced unasked", async () => {
    const { posted, entry, click, input, window } = await setup({ vaultDown: true });
    await click(entry("github")!.querySelector(".mcp-entry-btn"));
    input("mcp-entry-token-value", TOKEN);
    await click(entry("github")!.querySelector('.mcp-entry-token .cat-btn.primary'));
    expect(posted).toEqual([]);
    expect((window as unknown as { confirm: ReturnType<typeof vi.fn> }).confirm).not.toHaveBeenCalled();
    expect(entry("github")!.querySelector(".mcp-entry-result.bad")?.textContent).toContain("Your vault could not be read");
  });

  it("keeps a token being typed when the page redraws for another change", async () => {
    const { window, entry, click, input, doc } = await setup();
    await click(entry("github")!.querySelector(".mcp-entry-btn"));
    input("mcp-entry-token-value", TOKEN);
    await (window.eval("loadMcpServers()") as Promise<void>);
    expect((doc.getElementById("mcp-entry-token-value") as unknown as HTMLInputElement).value).toBe(TOKEN);
  });

  it("turns off Add on a local entry where this computer cannot run it guarded, and says why", async () => {
    const { window, entry, posted } = await setup({ sandboxSupported: false });
    for (const e of MCP_SERVER_CATALOG) {
      const button = entry(e.id)!.querySelector(".mcp-entry-btn") as unknown as HTMLButtonElement;
      expect(button.disabled).toBe(e.kind !== "remote");
      expect(!!entry(e.id)!.textContent?.includes("add it by hand under Command as trusted")).toBe(e.kind !== "remote");
    }
    await (window.eval("addMcpCatalogEntry('reference-postgres')") as Promise<void>);
    expect(posted).toEqual([]);
  });

  it("uses a token already in the vault by approving it for the server's address, and asks for one when none is saved", async () => {
    const saved = await setup({ secrets: ["HF_TOKEN"] });
    await saved.click(saved.entry("huggingface")!.querySelector(".mcp-entry-btn"));
    expect(saved.entry("huggingface")!.textContent).toContain("A HF_TOKEN is already saved.");
    await saved.click(saved.entry("huggingface")!.querySelector('.mcp-entry-token .cat-btn.primary'));
    expect(saved.posted).toEqual([
      { path: "/api/mcp/servers", body: { name: "huggingface", catalogId: "huggingface" } },
      { path: "/api/secrets/HF_TOKEN/approve-origin", body: { origin: "https://huggingface.co/mcp" } },
      { path: "/api/mcp/servers/toggle", body: { name: "huggingface", disabled: false } },
    ]);
    const none = await setup();
    await none.click(none.entry("zapier")!.querySelector(".mcp-entry-btn"));
    await none.click(none.entry("zapier")!.querySelector('.mcp-entry-token .cat-btn.primary'));
    expect(none.posted).toEqual([]);
    expect(none.entry("zapier")!.querySelector(".mcp-entry-result.bad")?.textContent).toBe("Paste the token first.");
  });

  it("names the added server so it does not collide with one already there", async () => {
    const { posted, entry, click } = await setup({ servers: [{ kind: "stdio", name: "notion", command: "npx", args: [] }] });
    await click(entry("notion")!.querySelector(".mcp-entry-btn"));
    expect(posted[0].body).toEqual({ name: "notion-2", catalogId: "notion" });
  });

  it("under strict web access, names the hosts to allow and links to Web access, allowing nothing itself", async () => {
    const { entry, posted, window } = await setup({ hostsToAllow: { atlassian: ["mcp.atlassian.com", "auth.atlassian.com"] } });
    const note = entry("atlassian")!.querySelector(".mcp-entry-note")!;
    expect(note.textContent?.replace(/\s+/g, " ")).toContain("Web access is strict. Allow mcp.atlassian.com, auth.atlassian.com in Settings → Security → Web access");
    expect(note.querySelector('a[onclick^="openMcpWebAccess"]')).not.toBeNull();
    expect(entry("linear")!.querySelector(".mcp-entry-note")).toBeNull();
    const tabs: string[] = [];
    (window as unknown as Record<string, unknown>).switchTab = (id: string) => { tabs.push(id); };
    window.eval("openMcpWebAccess()");
    expect(tabs).toEqual(["security"]);
    expect(posted).toEqual([]);
  });

  it("is filtered by the search like the apps, and left out under Connected", async () => {
    const { window, doc, entry } = await setup();
    (doc.getElementById("cat-search") as unknown as HTMLInputElement).value = "jira";
    window.eval("drawCatalog()");
    expect(entry("atlassian")!.hidden).toBe(false);
    expect(entry("linear")!.hidden).toBe(true);
    (doc.getElementById("cat-search") as unknown as HTMLInputElement).value = "";
    window.eval("setCatalogFilter('connected')");
    expect((doc.getElementById("mcp-catalog-entries") as unknown as HTMLElement).hidden).toBe(true);
    window.eval("setCatalogFilter('mcp')");
    expect((doc.getElementById("mcp-catalog-entries") as unknown as HTMLElement).hidden).toBe(false);
  });
});

describe("adding a remote server by its address", () => {
  it("switches the form between Command and Remote (URL)", async () => {
    const { window, doc } = await setup();
    const shown = (id: string) => !(doc.getElementById(id)!.closest(".field") as unknown as HTMLElement).hidden;
    expect(shown("mcp-new-command")).toBe(true);
    expect((doc.getElementById("mcp-remote-fields") as unknown as HTMLElement).hidden).toBe(true);
    window.eval("setMcpAddMode('remote')");
    for (const id of ["mcp-new-command", "mcp-new-args", "mcp-new-execution", "mcp-new-env", "mcp-new-manifest"]) expect(shown(id)).toBe(false);
    expect(shown("mcp-new-name")).toBe(true);
    expect((doc.getElementById("mcp-remote-fields") as unknown as HTMLElement).hidden).toBe(false);
    expect([...doc.querySelectorAll("#mcp-new-transport option")].map((o) => (o as unknown as HTMLOptionElement).value)).toEqual(["auto", "streamable-http", "sse"]);
    expect(doc.querySelector('[data-mcp-mode="remote"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("sends headers as ${secret:} references to a picked secret or one created here, approved for that address", async () => {
    const { window, doc, posted, input } = await setup({ secrets: ["DOCS_TOKEN"] });
    window.eval("setMcpAddMode('remote')");
    input("mcp-new-name", "docs");
    input("mcp-new-url", "https://mcp.example.com/mcp");
    (doc.getElementById("mcp-new-transport") as unknown as HTMLSelectElement).value = "sse";
    await (window.eval("addMcpHeaderRow()") as Promise<void>);
    await (window.eval("addMcpHeaderRow()") as Promise<void>);
    const [picked, fresh] = [...doc.querySelectorAll("[data-mcp-header]")];
    expect([...picked.querySelectorAll("[data-h-secret] option")].map((o) => (o as unknown as HTMLOptionElement).value)).toEqual(["", "DOCS_TOKEN", "__new"]);
    (picked.querySelector("[data-h-secret]") as unknown as HTMLSelectElement).value = "DOCS_TOKEN";
    (fresh.querySelector("[data-h-name]") as unknown as HTMLInputElement).value = "X-Team";
    (fresh.querySelector("[data-h-scheme]") as unknown as HTMLSelectElement).value = "";
    (fresh.querySelector("[data-h-secret]") as unknown as HTMLSelectElement).value = "__new";
    (fresh.querySelector("[data-h-new-name]") as unknown as HTMLInputElement).value = "docs team";
    (fresh.querySelector("[data-h-new-value]") as unknown as HTMLInputElement).value = TOKEN;
    await (window.eval("addMcpServer()") as Promise<void>);
    expect(posted).toEqual([
      { path: "/api/mcp/servers", body: { name: "docs", url: "https://mcp.example.com/mcp", transport: "sse", headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}", "X-Team": "${secret:DOCS_TEAM}" } } },
      { path: "/api/secrets", body: { name: "DOCS_TEAM", value: TOKEN, url: "https://mcp.example.com/mcp" } },
      { path: "/api/secrets/DOCS_TOKEN/approve-origin", body: { origin: "https://mcp.example.com/mcp" } },
      { path: "/api/mcp/servers/toggle", body: { name: "docs", disabled: false } },
    ]);
    expect(JSON.stringify(posted[0])).not.toContain(TOKEN);
  });

  it("sends an OAuth client ID, and a client secret only as the name it is saved under", async () => {
    const { window, posted, input } = await setup({ secrets: [] });
    window.eval("setMcpAddMode('remote')");
    input("mcp-new-name", "docs");
    input("mcp-new-url", "https://mcp.example.com/mcp");
    input("mcp-new-client-id", "lax-desktop");
    input("mcp-new-client-secret", TOKEN);
    await (window.eval("addMcpServer()") as Promise<void>);
    expect(posted.slice(0, 2)).toEqual([
      { path: "/api/mcp/servers", body: { name: "docs", url: "https://mcp.example.com/mcp", transport: "auto", auth: { type: "oauth", clientId: "lax-desktop", clientSecretRef: "MCP_DOCS_CLIENT_SECRET" } } },
      { path: "/api/secrets", body: { name: "MCP_DOCS_CLIENT_SECRET", value: TOKEN, url: "https://mcp.example.com/mcp" } },
    ]);
    expect(JSON.stringify(posted[0])).not.toContain(TOKEN);
    expect(isAppHeldSecretName("MCP_DOCS_CLIENT_SECRET")).toBe(false);
  });

  it("refuses a client secret with no client ID, or one whose vault name is taken", async () => {
    const lone = await setup({ secrets: [] });
    lone.window.eval("setMcpAddMode('remote')");
    lone.input("mcp-new-name", "docs");
    lone.input("mcp-new-url", "https://mcp.example.com/mcp");
    lone.input("mcp-new-client-secret", TOKEN);
    await (lone.window.eval("addMcpServer()") as Promise<void>);
    const taken = await setup({ secrets: ["MCP_DOCS_CLIENT_SECRET"] });
    taken.window.eval("setMcpAddMode('remote')");
    taken.input("mcp-new-name", "docs");
    taken.input("mcp-new-url", "https://mcp.example.com/mcp");
    taken.input("mcp-new-client-id", "lax-desktop");
    taken.input("mcp-new-client-secret", TOKEN);
    await (taken.window.eval("addMcpServer()") as Promise<void>);
    const alert = (s: typeof lone) => (s.window as unknown as { alert: ReturnType<typeof vi.fn> }).alert;
    expect(alert(lone)).toHaveBeenLastCalledWith("A client secret goes with a client ID: give the ID too.");
    expect(alert(taken)).toHaveBeenLastCalledWith(expect.stringContaining("MCP_DOCS_CLIENT_SECRET is already saved"));
    expect([...lone.posted, ...taken.posted]).toEqual([]);
  });

  /** The remote form filled in: a picked saved secret and a new one, against the faked vault. */
  async function remoteForm(faked: Faked, url: string) {
    const s = await setup(faked);
    s.window.eval("setMcpAddMode('remote')");
    s.input("mcp-new-name", "docs");
    s.input("mcp-new-url", url);
    await (s.window.eval("addMcpHeaderRow()") as Promise<void>);
    await (s.window.eval("addMcpHeaderRow()") as Promise<void>);
    const [picked, fresh] = [...s.doc.querySelectorAll("[data-mcp-header]")];
    (picked.querySelector("[data-h-secret]") as unknown as HTMLSelectElement).value = "OPENAI_API_KEY";
    (fresh.querySelector("[data-h-name]") as unknown as HTMLInputElement).value = "X-Team";
    (fresh.querySelector("[data-h-secret]") as unknown as HTMLSelectElement).value = "__new";
    (fresh.querySelector("[data-h-new-name]") as unknown as HTMLInputElement).value = "TEAM_KEY";
    (fresh.querySelector("[data-h-new-value]") as unknown as HTMLInputElement).value = TOKEN;
    const alerts = (s.window as unknown as { alert: ReturnType<typeof vi.fn> }).alert;
    return { ...s, alerts, add: () => s.window.eval("addMcpServer()") as Promise<void> };
  }

  it("leaves no secret or approval behind when the route refuses the add", async () => {
    const { posted, alerts, add } = await remoteForm({ secrets: ["OPENAI_API_KEY"], refuseAdd: "the server could not be added" }, "https://mcp.example.com/mcp");
    await add();
    expect(posted.map((p) => p.path)).toEqual(["/api/mcp/servers"]);
    expect(alerts).toHaveBeenLastCalledWith("Failed to add server: the server could not be added");
  });

  it("shows an address as it is read, and sends it only once the user has seen that form", async () => {
    const { posted, alerts, add, doc } = await remoteForm({ secrets: ["OPENAI_API_KEY"] }, "https://MCP.Example.com");
    await add();
    expect(alerts).toHaveBeenLastCalledWith("The address reads as https://mcp.example.com/. Check it, then press Add again.");
    expect((doc.getElementById("mcp-new-url") as unknown as HTMLInputElement).value).toBe("https://mcp.example.com/");
    expect(posted).toEqual([]);
    await add();
    expect(posted[0]).toMatchObject({ path: "/api/mcp/servers", body: { url: "https://mcp.example.com/" } });
  });

  it("refuses, before anything is written, a user name in the address, a name already added and an unreadable vault", async () => {
    const userinfo = await remoteForm({ secrets: ["OPENAI_API_KEY"] }, "https://me:pw@mcp.example.com/mcp");
    await userinfo.add();
    expect(userinfo.alerts).toHaveBeenLastCalledWith(expect.stringContaining("must not carry a user name or password"));
    const taken = await remoteForm({ secrets: ["OPENAI_API_KEY"], servers: [{ kind: "remote", name: "docs", url: "https://other.example.com/mcp" }] }, "https://mcp.example.com/mcp");
    await taken.add();
    expect(taken.alerts).toHaveBeenLastCalledWith('A server named "docs" is already added. Give this one another name.');
    const down = await remoteForm({ vaultDown: true }, "https://mcp.example.com/mcp");
    // No saved secret can be listed to pick; the new one is what must not be written blind.
    down.doc.querySelector("[data-mcp-header]")!.remove();
    await down.add();
    expect(down.alerts).toHaveBeenLastCalledWith(expect.stringContaining("Your vault could not be read"));
    for (const s of [userinfo, taken, down]) expect(s.posted).toEqual([]);
  });

  it("never offers or creates a name the app keeps for its own sign-ins, as the vault's owner shapes it", async () => {
    const held = "MCP_OAUTH_0123456789ABCDEF_01234567_ACCESS";
    expect(isAppHeldSecretName(held)).toBe(true);
    const { window, doc, posted, alerts, add } = await remoteForm({ secrets: ["OPENAI_API_KEY"], appHeld: [held, "MCP_OAUTH_0123456789ABCDEF_01234567_REFRESH"] }, "https://mcp.example.com/mcp");
    const options = [...doc.querySelector("[data-h-secret]")!.querySelectorAll("option")].map((o) => (o as unknown as HTMLOptionElement).value);
    expect(options).toEqual(["", "OPENAI_API_KEY", "__new"]);
    // A new secret in that shape, typed in any case: refused before the add is posted.
    const fresh = doc.querySelectorAll("[data-mcp-header]")[1];
    (fresh.querySelector("[data-h-new-name]") as unknown as HTMLInputElement).value = "mcp_oauth_fedcba9876543210_89abcdef_refresh";
    await add();
    expect(alerts).toHaveBeenLastCalledWith("MCP_OAUTH_FEDCBA9876543210_89ABCDEF_REFRESH is a name Local Agent X keeps for its own sign-ins: give the X-Team header's new secret another name.");
    // A name that only starts like one is an ordinary secret.
    (fresh.querySelector("[data-h-new-name]") as unknown as HTMLInputElement).value = "MCP_OAUTH_CLIENT_SECRET";
    expect(window.eval("isMcpAppHeldName('MCP_OAUTH_CLIENT_SECRET')")).toBe(false);
    expect(posted).toEqual([]);
    await add();
    expect(posted.map((p) => p.path)).toEqual(["/api/mcp/servers", "/api/secrets", "/api/secrets/OPENAI_API_KEY/approve-origin", "/api/mcp/servers/toggle"]);
  });

  it("refuses a header named twice, in any case, and two new secrets of one name, before anything is posted", async () => {
    const twice = await remoteForm({ secrets: ["OPENAI_API_KEY"] }, "https://mcp.example.com/mcp");
    (twice.doc.querySelectorAll("[data-mcp-header]")[1].querySelector("[data-h-name]") as unknown as HTMLInputElement).value = "authorization";
    await twice.add();
    expect(twice.alerts).toHaveBeenLastCalledWith("The authorization header is given twice. Keep one.");
    const sameSecret = await remoteForm({ secrets: ["OPENAI_API_KEY"] }, "https://mcp.example.com/mcp");
    const [first] = [...sameSecret.doc.querySelectorAll("[data-mcp-header]")];
    (first.querySelector("[data-h-secret]") as unknown as HTMLSelectElement).value = "__new";
    (first.querySelector("[data-h-new-name]") as unknown as HTMLInputElement).value = "team key";
    (first.querySelector("[data-h-new-value]") as unknown as HTMLInputElement).value = "another-value";
    await sameSecret.add();
    expect(sameSecret.alerts).toHaveBeenLastCalledWith("Two new secrets are named TEAM_KEY. Give each its own name.");
    for (const s of [twice, sameSecret]) expect(s.posted).toEqual([]);
  });

  it("refuses an address that is not https, and a header with no secret, before saving anything", async () => {
    const { window, posted, input, doc } = await setup();
    const alerts = (window as unknown as { alert: ReturnType<typeof vi.fn> }).alert;
    window.eval("setMcpAddMode('remote')");
    input("mcp-new-name", "plain");
    input("mcp-new-url", "http://mcp.example.com/mcp");
    await (window.eval("addMcpServer()") as Promise<void>);
    expect(alerts).toHaveBeenLastCalledWith("The address must start with https://");
    input("mcp-new-url", "https://mcp.example.com/mcp");
    await (window.eval("addMcpHeaderRow()") as Promise<void>);
    expect(doc.querySelector("[data-h-name]")).not.toBeNull();
    await (window.eval("addMcpServer()") as Promise<void>);
    expect(alerts).toHaveBeenLastCalledWith("Choose a secret for the Authorization header.");
    expect(posted).toEqual([]);
  });
});

describe("a remote server's row", () => {
  it("shows its address, the transport it connected over, its sign-in, and Test, Sign out and Remove", async () => {
    const { doc } = await setup({ servers: [{
      kind: "remote", name: "docs", url: "https://mcp.example.com/mcp", transport: "auto", connectedTransport: "sse",
      connected: true, toolCount: 2, tools: ["a", "b"], authState: "signed-in", signInKept: true, headers: {},
    }, {
      kind: "remote", name: "gh", url: "https://api.githubcopilot.com/mcp/", transport: "streamable-http", connectedTransport: null,
      connected: false, toolCount: 0, authState: "none", headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" },
    }] });
    const rows = doc.getElementById("mcp-servers-list")!;
    const text = rows.textContent!.replace(/\s+/g, " ");
    expect(text).toContain("https://mcp.example.com/mcp");
    expect(text).toContain("Remote server (auto, connected over sse)");
    expect(text).toContain("Sign-in: signed in.");
    expect(text).toContain("Sign-in: your saved GITHUB_TOKEN in Authorization");
    const buttons = [...rows.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(buttons).toEqual(["Sign out", "Disable", "Test", "Remove", "Disable", "Test", "Remove"]);
  });
});
