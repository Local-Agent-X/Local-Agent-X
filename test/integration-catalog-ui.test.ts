// Tools & Integrations as a catalog (public/js/settings-catalog.js): the real
// tab markup from app.html, the real scripts and the real built-in
// declarations, with the server answers faked.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { BUILTIN_INTEGRATIONS } from "../src/integrations/builtins/index.js";

const html = readFileSync(join(process.cwd(), "public", "app.html"), "utf-8");
const tab = html.slice(html.indexOf('<div id="stab-integrations"'), html.indexOf("<!-- Agent Sync -->"));
const catalog = readFileSync(join(process.cwd(), "public", "js", "settings-catalog.js"), "utf-8");
const signin = readFileSync(join(process.cwd(), "public", "js", "settings-signin.js"), "utf-8");
const integrations = readFileSync(join(process.cwd(), "public", "js", "settings-integrations.js"), "utf-8");

const CONNECTED = new Set(["github", "shopify"]);
const apps = BUILTIN_INTEGRATIONS.map((d) => ({
  ...d, secretName: d.credentials[0]?.name ?? "", installed: CONNECTED.has(d.id),
  ...(d.id === "shopify" ? { siteValue: "yourstore" } : {}),
}));

async function setup(testAnswer: Record<string, unknown> = { ok: true, status: 200, statusText: "OK" }, list: unknown[] = apps) {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = tab;
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiJson = vi.fn(async (path: string) => {
    if (path === "/api/integrations") return list;
    if (path === "/api/personal-agents") return { agents: [{ name: "Dotty", personal: { connectors: ["integration:shopify"] } }, { name: "Steve", personal: { connectors: [] } }] };
    return [];
  });
  runtime.apiPost = vi.fn(async () => testAnswer);
  runtime.esc = (value: unknown) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  runtime.alert = vi.fn();
  window.eval(catalog);
  window.eval(signin);
  window.eval(integrations);
  await window.eval("loadIntegrations()") as Promise<void>;
  const doc = window.document;
  const sectionNames = () => [...doc.querySelectorAll("#integrations-list .cat-section h3")].map((h) => h.textContent);
  const rowNames = (title: string) => {
    const section = [...doc.querySelectorAll("#integrations-list .cat-section")].find((s) => s.querySelector("h3")?.textContent === title);
    return section ? [...section.querySelectorAll(".cat-row-name")].map((n) => n.textContent) : [];
  };
  return { window, doc, sectionNames, rowNames };
}

describe("the integrations catalog", () => {
  it("files every built-in under its category, with what is connected first", async () => {
    const { sectionNames, rowNames } = await setup();
    expect(sectionNames()).toEqual(["Connected", "Popular", "Communication", "Work & planning", "Developer", "Commerce", "Media & social"]);
    expect(rowNames("Connected")).toEqual(["GitHub", "Shopify"]);
    const filed = ["Communication", "Work & planning", "Developer", "Commerce", "Media & social"].flatMap(rowNames);
    expect(filed).toHaveLength(BUILTIN_INTEGRATIONS.length);
  });

  it("says on each row whether it is connected, ready to set up, or waits for sign-in", async () => {
    const { doc } = await setup();
    const state = (id: string) => doc.querySelector(`#integrations-list [data-cat-app="${id}"] .cat-state`)?.textContent;
    expect(state("github")).toBe("Connected");
    expect(state("stripe")).toBe("Set up");
    expect(state("instagram")).toBe("Sign in");
  });

  it("searches names and descriptions into one list, and says when nothing matches", async () => {
    const { window, doc, sectionNames, rowNames } = await setup();
    (doc.getElementById("cat-search") as unknown as HTMLInputElement).value = "mail";
    window.eval("drawCatalog()");
    expect(sectionNames()).toEqual(["Results"]);
    expect(rowNames("Results")).toEqual(expect.arrayContaining(["Email (SMTP/IMAP)", "Resend", "SendGrid", "Postmark"]));
    (doc.getElementById("cat-search") as unknown as HTMLInputElement).value = "zzzz";
    window.eval("drawCatalog()");
    expect(doc.querySelector("#integrations-list .cat-empty")?.textContent).toContain("No app matches");
  });

  it("filters to what is connected, or to one kind", async () => {
    const { window, doc, sectionNames } = await setup();
    window.eval("setCatalogFilter('connected')");
    expect(sectionNames()).toEqual(["Connected"]);
    const shown = () => [...doc.querySelectorAll("[data-cat-kind]")].filter((s) => !(s as unknown as HTMLElement).hidden).map((s) => (s as unknown as HTMLElement).dataset.catKind);
    // The mailboxes are connected things too (settings-mailboxes.js), and so
    // are the callers this machine serves (the second MCP section, settings-mcp-serve.js).
    expect(shown()).toEqual(["apps", "mcp", "mcp", "plugins"]);
    window.eval("setCatalogFilter('mcp')");
    expect((doc.getElementById("integrations-list") as unknown as HTMLElement).hidden).toBe(true);
    expect(shown()).toEqual(["mcp", "mcp"]);
    expect(doc.getElementById("mcp-serve-section")?.hidden).toBe(false);
    expect(doc.querySelector('[data-cat-filter="mcp"]')?.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("an app's panel", () => {
  it("offers Test and Disconnect for a connected app, says how it connects, and who can use it", async () => {
    const { window, doc } = await setup();
    window.eval("openCatalogApp('shopify')");
    await new Promise((r) => setTimeout(r, 0));
    const panel = doc.querySelector(".cat-panel")!;
    expect([...panel.querySelectorAll(".cat-actions button")].map((b) => b.textContent?.trim())).toEqual(["Test connection", "Disconnect"]);
    expect(panel.textContent).toContain("At your address: yourstore.myshopify.com.");
    expect(panel.textContent).toContain("Read-only by default");
    expect(doc.getElementById("cat-agents")?.textContent).toBe("Your main chat can use it. So can Dotty.");
  });

  it("offers Set up for an app not yet connected, and marks what needs sign-in", async () => {
    const { window, doc } = await setup();
    window.eval("openCatalogApp('ebay')");
    const panel = doc.querySelector(".cat-panel")!;
    expect([...panel.querySelectorAll(".cat-can li.later")].map((li) => li.textContent)).toContain("Get Orders · sign in for this");
    window.eval("openCatalogApp('stripe')");
    const stripe = doc.querySelector(".cat-panel")!;
    expect([...stripe.querySelectorAll(".cat-actions button")].map((b) => b.textContent?.trim())).toEqual(["Set up"]);
    expect(stripe.querySelector("details.cat-block")?.hasAttribute("open")).toBe(true);
  });

  it("sets up Spotify for search, and signs in for playback through the user's own app", async () => {
    const { window, doc } = await setup(undefined, apps.map((a) => (a.id === "spotify" ? { ...a, laxAppReady: false, ownAppSaved: false, signedIn: false } : a)));
    expect(doc.querySelector('#integrations-list [data-cat-app="spotify"] .cat-state')?.textContent).toBe("Set up");
    window.eval("openCatalogApp('spotify')");
    const panel = doc.querySelector(".cat-panel")!;
    expect([...panel.querySelectorAll(".cat-actions button")].map((b) => b.textContent?.trim())).toEqual(["Set up", "Sign in with Spotify"]);
    const later = [...panel.querySelectorAll(".cat-can li.later")].map((li) => li.textContent);
    expect(later).toContain("Play · sign in for this");
    expect(later).toContain("Create Playlist · sign in for this");
    expect(later.some((line) => line?.startsWith("Search"))).toBe(false);
    expect(panel.textContent).toContain("Spotify signs in only through your own Spotify app");
    // A Spotify app signs in with PKCE: there is no secret to paste.
    expect(panel.querySelector("[data-signin-client-id]")).not.toBeNull();
    expect(panel.querySelector("[data-signin-client-secret]")).toBeNull();
    expect(panel.querySelector("details.cat-own")?.hasAttribute("open")).toBe(true);
  });

  it("signs in to Facebook through the user's own app, with the relay address to register", async () => {
    const { window, doc } = await setup(undefined, apps.map((a) => (a.id === "facebook" ? { ...a, laxAppReady: false, ownAppSaved: false, signedIn: false } : a)));
    expect(doc.querySelector('#integrations-list [data-cat-app="facebook"] .cat-state')?.textContent).toBe("Sign in");
    window.eval("openCatalogApp('facebook')");
    const panel = doc.querySelector(".cat-panel")!;
    expect(panel.querySelector('.cat-actions [data-cat-id="facebook"][onclick^="startCatalogSignIn"]')?.textContent).toBe("Sign in with Facebook");
    // A Meta app has a secret, which the trade for a lasting token needs.
    expect(panel.querySelector("[data-signin-client-id]")).not.toBeNull();
    expect(panel.querySelector("[data-signin-client-secret]")).not.toBeNull();
    expect(panel.querySelector(".cat-steps")?.textContent).toContain("https://signin.agentxos.ai/callback");
    expect(panel.textContent).not.toContain("Sign-in coming");
  });

  it("shows who is signed in to X, and what posting no longer waits for", async () => {
    const { window, doc } = await setup(undefined, apps.map((a) => (a.id === "twitter"
      ? { ...a, installed: true, laxAppReady: false, ownAppSaved: true, signedIn: true, oauthAccount: "lax_dev" } : a)));
    window.eval("openCatalogApp('twitter')");
    const panel = doc.querySelector(".cat-panel")!;
    expect(panel.textContent).toContain("Signed in as lax_dev.");
    expect(panel.querySelectorAll(".cat-can li.later")).toHaveLength(0);
    expect(panel.querySelector('.cat-actions [data-cat-id="twitter"][onclick^="startCatalogSignIn"]')?.textContent).toBe("Sign in again");
    expect(panel.querySelector("details.cat-own")?.hasAttribute("open")).toBe(false);
  });

  it("puts Test's answer in the panel, with the reason when it fails", async () => {
    const { window, doc } = await setup({ ok: false, status: 401, reason: "GitHub rejected the credential." });
    window.eval("openCatalogApp('github')");
    await window.eval("testIntegration('github')") as Promise<void>;
    const result = doc.getElementById("cat-result")!;
    expect((result as unknown as HTMLElement).hidden).toBe(false);
    expect(result.className).toContain("bad");
    expect(result.textContent).toBe("Not working: GitHub rejected the credential.");
  });

  it("asks before a secret first goes to an integration's address, and tests again after a yes", async () => {
    const { window, doc } = await setup();
    window.eval("openCatalogApp('github')");
    const posts: unknown[] = [];
    const runtime = window as unknown as Record<string, unknown>;
    const answers = [{ ok: false, needsApproval: { secret: "ACME_KEY", origin: "https://api.acme.example" }, reason: "not approved" }, { ok: true }, { ok: true, status: 200 }];
    runtime.apiPost = async (...call: unknown[]) => { posts.push(call); return answers.shift(); };
    let asked = "";
    runtime.confirm = (text: string) => { asked = text; return true; };
    await window.eval("testIntegration('github')") as Promise<void>;
    expect(asked).toContain("Send ACME_KEY to https://api.acme.example?");
    expect(posts).toEqual([
      ["/api/integrations/test", { id: "github" }],
      ["/api/secrets/ACME_KEY/approve-origin", { origin: "https://api.acme.example" }],
      ["/api/integrations/test", { id: "github" }],
    ]);
    expect(doc.getElementById("cat-result")!.className).toContain("ok");
  });

  it("closes on Escape", async () => {
    const { window, doc } = await setup();
    window.eval("openCatalogApp('github')");
    doc.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
    expect(doc.getElementById("cat-panel-scrim")).toBeNull();
  });
});

describe("signing in to Google from its panel", () => {
  async function googleSetup(laxAppReady: boolean) {
    // The server says whether LAX's own app is set up, in the list it sends.
    return setup(undefined, apps.map((a) => (a.id === "google-workspace" ? { ...a, laxAppReady } : a)));
  }

  it("shows Sign in on the row, the access the user can add, and that it goes through their own app", async () => {
    const { window, doc } = await googleSetup(false);
    expect(doc.querySelector('#integrations-list [data-cat-app="google-workspace"] .cat-state')?.textContent).toBe("Sign in");
    window.eval("openCatalogApp('google-workspace')");
    const panel = doc.querySelector(".cat-panel")!;
    expect([...panel.querySelectorAll("[data-signin-option]")].map((b) => (b as unknown as HTMLElement).dataset.signinOption)).toEqual(["mailbox", "calendar-write", "drive-write", "gmail-organize"]);
    expect(panel.querySelector("details.cat-own")?.hasAttribute("open")).toBe(true);
    expect(panel.textContent).toContain("Google signs in only through your own Google app");
    expect(panel.querySelector('.cat-actions [data-cat-id="google-workspace"]')?.textContent).toBe("Sign in with Google");
    // Adding events needs the calendar option, which isn't granted yet.
    expect(panel.textContent).toContain("Add Event · add it at sign-in");
  });

  it("starts the sign-in with what the user ticked and opens Google", async () => {
    const { window, doc } = await googleSetup(true);
    const runtime = window as unknown as Record<string, unknown>;
    const posted: unknown[] = [];
    runtime.apiPost = vi.fn(async (_path: string, body: unknown) => { posted.push(body); return { authUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1" }; });
    const opened: string[] = [];
    runtime.open = vi.fn((url: string) => { opened.push(url); return null; });
    window.eval("openCatalogApp('google-workspace')");
    (doc.querySelector('[data-signin-option="calendar-write"]') as unknown as HTMLInputElement).checked = true;
    await window.eval("startCatalogSignIn('google-workspace')") as Promise<void>;
    expect(posted).toEqual([{ id: "google-workspace", options: ["calendar-write"] }]);
    expect(opened).toEqual(["https://accounts.google.com/o/oauth2/v2/auth?x=1"]);
    expect(doc.getElementById("cat-result")?.textContent).toContain("Approve in the browser tab that just opened");
    // Closing the page stops the sign-in watch it started.
    await (window as unknown as { happyDOM: { close(): Promise<void> } }).happyDOM.close();
  });

  it("lists each signed-in account with its own Disconnect, and offers to add another", async () => {
    const accounts = [{ key: "", account: "home@example.com", options: [] }, { key: "SHOP", account: "shop@example.com", options: ["mailbox"] }];
    const { window, doc } = await setup(undefined, apps.map((a) => (a.id === "google-workspace"
      ? { ...a, installed: true, laxAppReady: false, ownAppSaved: true, signedIn: true, oauthAccount: "home@example.com", oauthOptions: [], accounts } : a)));
    window.eval("openCatalogApp('google-workspace')");
    const panel = doc.querySelector(".cat-panel")!;
    expect(panel.textContent).toContain("Signed in as home@example.com, shop@example.com.");
    expect([...panel.querySelectorAll("[data-cat-account]")].map((b) => (b as unknown as HTMLElement).dataset.catName)).toEqual(["home@example.com", "shop@example.com"]);
    expect(panel.querySelector('[onclick^="startCatalogSignIn"]')?.textContent).toBe("Sign in with Google");
    const runtime = window as unknown as Record<string, unknown>;
    runtime.confirm = () => true;
    await window.eval("disconnectAccount('google-workspace', 'SHOP', 'shop@example.com')") as Promise<void>;
    expect(runtime.apiPost).toHaveBeenCalledWith("/api/integrations/uninstall", { id: "google-workspace", account: "SHOP" });
  });
});
