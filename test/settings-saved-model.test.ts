// Opening Settings shows the saved model, and a SAVE that did not touch the
// model keeps it. Runs the real page scripts (settings-save-load.js,
// settings-providers.js, settings-ollama.js, provider-registry.js) on the real
// Provider and Model fields from app.html, against stand-in endpoints that
// answer on a later tick.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const read = (file: string) => readFileSync(join(process.cwd(), "public", file), "utf-8");
const FIELDS = read("app.html").split("\n")
  .filter((line) => line.includes('id="cfg-provider"') || line.includes('id="cfg-model-select"')).join("\n");

const REGISTRY = [
  { id: "anthropic", defaultModel: "claude-one", chatModels: ["claude-one", "claude-two", "claude-three"] },
  { id: "xai", defaultModel: "grok-one", chatModels: ["grok-one", "grok-two", "grok-three"] },
  { id: "custom", defaultModel: "", chatModels: [] },
];
const LOCAL = ["llama:8b", "qwen:14b", "mistral:7b"];
const CLOUD = ["big-one", "big-two", "big-three"];

type Body = Record<string, unknown>;

async function openSettings(saved: Body) {
  const window = new Window({ url: "http://127.0.0.1:7007" });
  const page = window as unknown as Record<string, unknown>;
  const answers: Record<string, unknown> = {
    "/api/settings": saved,
    "/api/providers/registry": { providers: REGISTRY },
    "/api/models/local": { models: LOCAL.map((name) => ({ name })) },
    "/api/providers": { providers: [{ id: "ollama-cloud", models: CLOUD }] },
    "/api/secrets": [],
  };
  const answer = async (path: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (!(path in answers)) throw new Error(`unexpected request: ${path}`);
    return answers[path];
  };
  const posts: Body[] = [];
  page.apiJson = answer;
  page.apiFetch = async (path: string) => { const body = await answer(path); return { ok: true, json: async () => body }; };
  page.apiPost = async (path: string, body: Body) => {
    if (path === "/api/settings") posts.push(body);
    return { ok: true, modelCount: CLOUD.length };
  };
  page.esc = (text: unknown) => String(text);
  page.alert = (text: string) => { throw new Error(`unexpected alert: ${text}`); };
  for (const other of ["onEmbProviderChange", "checkSyncStatus", "saveSyncConfig"]) page[other] = () => undefined;
  window.document.body.innerHTML = `${FIELDS}<div id="ollama-cloud-card"></div>`;
  for (const script of ["provider-registry", "settings-providers", "settings-ollama", "settings-save-load"]) {
    window.eval(read(`js/${script}.js`));
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));
  await window.eval("loadSettings()");
  await settle();

  const el = (id: string) => window.document.getElementById(id) as unknown as HTMLInputElement;
  return {
    window, el, settle,
    select: el("cfg-model-select"),
    input: el("cfg-model"),
    shown: (id: string) => el(id).style.display !== "none",
    async save() { await window.eval("saveSettings()"); return posts.at(-1); },
  };
}

describe("opening Settings, then SAVE without touching the model", () => {
  it.each(["claude-one", "claude-two", "claude-three"])("keeps a model from the provider's list: %s", async (model) => {
    const page = await openSettings({ provider: "anthropic", model });
    expect(page.select.value).toBe(model);
    expect(page.input.value).toBe(model);
    expect(page.shown("cfg-model")).toBe(false);
    expect(await page.save()).toMatchObject({ provider: "anthropic", model });
  });

  it("a provider the app does not have is shown as not available, and SAVE keeps it", async () => {
    const page = await openSettings({ provider: "cerebras", model: "gpt-oss-120b" });
    expect(page.el("cfg-provider").value).toBe("cerebras");
    expect((page.el("cfg-provider") as unknown as HTMLSelectElement).selectedOptions[0].textContent).toBe("cerebras (not available)");
    expect(page.el("cfg-model-hint").textContent).toMatch(/cerebras is not available in Local Agent X\. Pick another provider/);
    expect(await page.save()).toMatchObject({ provider: "cerebras", model: "gpt-oss-120b" });
  });

  it("keeps a model that is not in the list, shown as a custom model", async () => {
    const page = await openSettings({ provider: "anthropic", model: "claude-private" });
    expect(page.select.value).toBe("__custom__");
    expect(page.shown("cfg-model")).toBe(true);
    expect(page.input.value).toBe("claude-private");
    expect(await page.save()).toMatchObject({ provider: "anthropic", model: "claude-private" });
  });

  it("local: shows the downloaded models with the saved one selected", async () => {
    const page = await openSettings({ provider: "local", model: "mistral:7b" });
    expect(page.shown("cfg-model-select")).toBe(true);
    expect(page.shown("cfg-model")).toBe(false);
    expect(page.shown("ollama-status")).toBe(true);
    expect(page.window.document.querySelectorAll("#cfg-model-select option")).toHaveLength(LOCAL.length);
    expect(page.select.value).toBe("mistral:7b");
    expect(await page.save()).toMatchObject({ provider: "local", model: "mistral:7b" });
  });

  it("ollama-cloud: shows the account's models with the saved one selected", async () => {
    const page = await openSettings({ provider: "ollama-cloud", model: "big-three" });
    expect(page.shown("cfg-model-select")).toBe(true);
    expect(page.shown("ollama-cloud-card")).toBe(true);
    expect(page.select.value).toBe("big-three");
    expect(await page.save()).toMatchObject({ provider: "ollama-cloud", model: "big-three" });
  });

  it("custom: shows the typed model and the saved base URL", async () => {
    const page = await openSettings({ provider: "custom", model: "my-model", customBaseUrl: "https://models.example/v1" });
    expect(page.shown("cfg-model-select")).toBe(false);
    expect(page.shown("cfg-model")).toBe(true);
    expect(page.input.value).toBe("my-model");
    expect(page.el("cfg-custom-url").value).toBe("https://models.example/v1");
    expect(await page.save()).toMatchObject({ provider: "custom", model: "my-model", customBaseUrl: "https://models.example/v1" });
  });

  it("no saved model: starts on the first in the list", async () => {
    const page = await openSettings({ provider: "anthropic" });
    expect(page.select.value).toBe("claude-one");
    expect(page.input.value).toBe("claude-one");
    expect(await page.save()).toMatchObject({ provider: "anthropic", model: "claude-one" });
  });
});

it("changing the provider afterwards starts on the new provider's first model", async () => {
  const page = await openSettings({ provider: "anthropic", model: "claude-three" });
  page.el("cfg-provider").value = "xai";
  await page.window.eval('onProviderChange("xai")');
  expect(page.select.value).toBe("grok-one");
  expect(await page.save()).toMatchObject({ provider: "xai", model: "grok-one" });
});
