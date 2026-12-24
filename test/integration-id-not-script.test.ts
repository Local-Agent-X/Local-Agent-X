// An integration's id can come from the agent, so from any page it read, and
// one stored before the route checked ids is still there. Here the real scripts
// are clicked through (catalog row, Set up, Connect) with inline handlers
// running, as in the app window: the id must only ever travel as data.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const publicFile = (...path: string[]) => readFileSync(join(process.cwd(), "public", ...path), "utf-8");
const html = publicFile("app.html");
const tab = html.slice(html.indexOf('<div id="stab-integrations"'), html.indexOf("<!-- Agent Sync -->"));
const scripts = ["settings-catalog.js", "settings-signin.js", "settings-integrations.js"].map((name) => publicFile("js", name));

async function setup(id: string, postAnswer: unknown = { ok: true }) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = tab;
  const app = {
    id, name: "Planted", icon: "", description: "Planted", authInstructions: "", docsUrl: "", baseUrl: "https://api.example.com",
    builtin: false, installed: false, enabled: true, endpoints: [], secretName: "", credentials: [],
  };
  const calls: Array<{ path: string; body: unknown }> = [];
  const alerts: string[] = [];
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiJson = vi.fn(async (path: string) => {
    if (path === "/api/integrations") return [app];
    return path.startsWith("/api/integrations/") ? app : [];
  });
  runtime.apiPost = vi.fn(async (path: string, body: unknown) => { calls.push({ path, body }); return postAnswer; });
  runtime.esc = (value: unknown) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  runtime.alert = (message: string) => { alerts.push(message); };
  runtime.planted = vi.fn();
  for (const script of scripts) window.eval(script);
  await window.eval("loadIntegrations()") as Promise<void>;
  const press = (within: string, label: string) => {
    const button = [...doc.querySelectorAll(`${within} button`)].find((b) => b.textContent.trim() === label);
    (button as unknown as { click(): void }).click();
  };
  return { window, doc, calls, alerts, press, planted: runtime.planted };
}

describe("an integration id in the Settings page", () => {
  it.each([
    ["an ordinary id", "acme-crm_2"],
    ["a quote and script", "x');planted('"],
    ["an already escaped quote and script", "x&#39;);planted(&#39;"],
    ["a backslash, a quote and script", "x\\');planted('"],
    ["a way out of the attribute", "x\" onfocus=\"planted()\" autofocus x=\""],
    ["markup", "x\"><b id=\"planted-markup\" onclick=\"planted()\"></b>"],
  ])("goes from the catalog through Set up and Connect as data: %s", async (_label, id) => {
    const { doc, calls, press, planted } = await setup(id);

    (doc.querySelector("#integrations-list [data-cat-app]") as unknown as { click(): void }).click();
    press("#cat-panel-scrim", "Set up");
    await vi.waitFor(() => expect(doc.getElementById("install-modal")).not.toBeNull());
    expect(doc.getElementById("planted-markup")).toBeNull();
    press("#install-modal", "Connect");
    expect(planted).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(calls[0]).toEqual({ path: "/api/integrations/install", body: { id, secretValues: {} } }));
  });

  it("says why when the server refuses a new integration, and keeps what was typed", async () => {
    const { window, doc, alerts } = await setup("acme", { error: "Invalid integration ID" });
    const field = (id: string) => doc.getElementById(id) as unknown as HTMLInputElement;
    field("int-new-id").value = "My CRM";
    field("int-new-name").value = "My CRM";
    field("int-new-url").value = "https://api.mycrm.example";

    await window.eval("addCustomIntegration()") as Promise<void>;

    expect(alerts).toEqual(["Failed: Invalid integration ID"]);
    expect(field("int-new-id").value).toBe("My CRM");
  });

  it.each([
    ["left blank, named after the id", "", "MY_CRM_API_KEY"],
    ["typed", "my-crm token", "MY_CRM_TOKEN"],
  ])("sends a secret name the vault can hold: %s", async (_label, typed, secretName) => {
    const { window, doc, calls, alerts } = await setup("acme");
    const field = (id: string) => doc.getElementById(id) as unknown as HTMLInputElement;
    field("int-new-id").value = "my-crm";
    field("int-new-name").value = "My CRM";
    field("int-new-url").value = "https://api.mycrm.example";
    field("int-new-secret").value = typed;

    await window.eval("addCustomIntegration()") as Promise<void>;

    expect(alerts).toEqual([]);
    expect(calls).toEqual([{ path: "/api/integrations", body: expect.objectContaining({ id: "my-crm", secretName }) }]);
  });
});
