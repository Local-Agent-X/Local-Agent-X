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
const integrations = readFileSync(join(process.cwd(), "public", "js", "settings-integrations.js"), "utf-8");

const CONNECTED = new Set(["github", "shopify"]);
const apps = BUILTIN_INTEGRATIONS.map((d) => ({
  ...d, secretName: d.credentials[0]?.name ?? "", installed: CONNECTED.has(d.id),
  ...(d.id === "shopify" ? { siteValue: "yourstore" } : {}),
}));

async function setup(testAnswer: Record<string, unknown> = { ok: true, status: 200, statusText: "OK" }) {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = tab;
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiJson = vi.fn(async (path: string) => {
    if (path === "/api/integrations") return apps;
    if (path === "/api/personal-agents") return { agents: [{ name: "Dotty", personal: { connectors: ["integration:shopify"] } }, { name: "Steve", personal: { connectors: [] } }] };
    return [];
  });
  runtime.apiPost = vi.fn(async () => testAnswer);
  runtime.esc = (value: unknown) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  runtime.alert = vi.fn();
  window.eval(catalog);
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
    expect(state("instagram")).toBe("Sign-in coming");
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
    expect(shown()).toEqual(["mcp", "plugins"]);
    window.eval("setCatalogFilter('mcp')");
    expect((doc.getElementById("integrations-list") as unknown as HTMLElement).hidden).toBe(true);
    expect(shown()).toEqual(["mcp"]);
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
    window.eval("openCatalogApp('spotify')");
    const panel = doc.querySelector(".cat-panel")!;
    expect([...panel.querySelectorAll(".cat-actions button")].map((b) => b.textContent?.trim())).toEqual(["Set up"]);
    expect([...panel.querySelectorAll(".cat-can li.later")].map((li) => li.textContent)).toEqual([
      "Get Playback · needs sign-in", "Play Track · needs sign-in", "Get Playlists · needs sign-in", "Add to Playlist · needs sign-in",
    ]);
    expect(panel.querySelector("details.cat-block")?.hasAttribute("open")).toBe(true);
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

  it("closes on Escape", async () => {
    const { window, doc } = await setup();
    window.eval("openCatalogApp('github')");
    doc.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
    expect(doc.getElementById("cat-panel-scrim")).toBeNull();
  });
});
