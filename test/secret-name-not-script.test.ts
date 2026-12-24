// A secret's name can come from an integration the agent declared, and one
// stored before the routes checked names is still in the vault. Here the real
// list is drawn and its cards clicked with inline handlers running, as in the
// app window: the name must only ever travel as data.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const publicFile = (...path: string[]) => readFileSync(join(process.cwd(), "public", ...path), "utf-8");
const html = publicFile("app.html");
const tab = html.slice(html.indexOf('<div id="stab-secrets"'), html.indexOf('<div id="secret-create-modal-overlay"'));
const script = publicFile("js", "secrets.js");

async function setup(name: string, service?: string) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = tab;
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiJson = vi.fn(async () => [
    { name: "FIRST_KEY", addedAt: 0, updatedAt: 0 },
    { name, service, addedAt: 0, updatedAt: 0 },
  ]);
  runtime.esc = (value: unknown) => String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;").replace(/"/g, "&quot;");
  const planted = vi.fn();
  runtime.planted = planted;
  window.eval(script);
  const select = vi.fn(runtime.selectSecretItem as (name: string) => void);
  runtime.selectSecretItem = select;
  await window.eval("loadSecrets()") as Promise<void>;
  return { doc, planted, select };
}

const PLANTED: Array<[string, string]> = [
  ["an ordinary name", "GITHUB_TOKEN"],
  ["a quote and script", "ACME_KEY');planted('"],
  ["an already escaped quote and script", "ACME_KEY&#39;);planted(&#39;"],
  ["a backslash, a quote and script", "ACME_KEY\\');planted('"],
  ["a way out of the attribute", "x\" onfocus=\"planted()\" autofocus x=\""],
  ["markup", "x\"><b id=\"planted-markup\" onclick=\"planted()\"></b>"],
];

describe("a secret's name in the Secrets tab", () => {
  it.each(PLANTED)("opens its own details when its card is clicked, as data: %s", async (_label, name) => {
    const { doc, planted, select } = await setup(name);
    const cards = doc.querySelectorAll("#secrets-list .drill-card");
    expect(cards).toHaveLength(2);

    (cards[1] as unknown as { click(): void }).click();

    expect(planted).not.toHaveBeenCalled();
    expect(doc.getElementById("planted-markup")).toBeNull();
    expect(select.mock.calls).toEqual([[name]]);
    expect(doc.getElementById("detail-name")?.textContent).toBe(name);
  });

  it.each(PLANTED)("shows a service label as text: %s", async (_label, service) => {
    const { doc, planted, select } = await setup("ACME_KEY", service);
    const card = doc.querySelectorAll("#secrets-list .drill-card")[1];
    expect(card.querySelector(".drill-card-sub")?.textContent).toBe(service);
    (card as unknown as { click(): void }).click();
    expect(planted).not.toHaveBeenCalled();
    expect(doc.getElementById("planted-markup")).toBeNull();
    expect(select.mock.calls).toEqual([["ACME_KEY"]]);
  });
});
