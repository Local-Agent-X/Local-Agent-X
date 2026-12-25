// What SAVE does with the model. While the provider stays the same the saved
// model is never replaced by an empty one (Ollama off, still loading, or without
// that model); when it changes, the old provider's model never goes with it. Runs the real page scripts
// (settings-save-load.js, settings-providers.js, settings-ollama.js,
// provider-registry.js) on the real Provider and Model fields from app.html.
// The stand-in server stores a POST with the real applySettings, so what an
// absent or empty model does is the server's answer, not the test's.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { loadConfig, setRuntimeConfig } from "../src/config.js";
import { applySettings } from "../src/settings-apply.js";
import { loadSettings, saveSettings } from "../src/settings.js";

vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn(() => 0) }));

const read = (file: string) => readFileSync(join(process.cwd(), "public", file), "utf-8");
const FIELDS = read("app.html").split("\n")
  .filter((line) => line.includes('id="cfg-provider"') || line.includes('id="cfg-model-select"')).join("\n");
const REGISTRY = [
  { id: "anthropic", defaultModel: "claude-one", chatModels: ["claude-one", "claude-two"] },
  { id: "xai", defaultModel: "grok-one", chatModels: ["grok-one", "grok-two"] },
  { id: "custom", defaultModel: "", chatModels: [] },
];
// GET /api/models/local with Ollama off: a 502 whose body is this.
const OLLAMA_OFF = { error: "Ollama not running. Start it with: ollama serve" };
const downloaded = (...names: string[]) => ({ models: names.map((name) => ({ name, size: 4_000_000_000 })) });

type Body = Record<string, unknown>;
type LocalModels = Body | Promise<never>;

async function openSettings(local: LocalModels, cloud: string[] = []) {
  const window = new Window({ url: "http://127.0.0.1:7007" });
  const page = window as unknown as Record<string, unknown>;
  const answers: Record<string, () => unknown> = {
    "/api/settings": () => ({ ...loadSettings() }),
    "/api/providers/registry": () => ({ providers: REGISTRY }),
    "/api/models/local": () => local,
    "/api/providers": () => ({ providers: [{ id: "ollama-cloud", models: cloud }] }),
    "/api/secrets": () => [],
  };
  const answer = async (path: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (!(path in answers)) throw new Error(`unexpected request: ${path}`);
    return answers[path]();
  };
  const posts: string[] = [];
  let failNext = false;
  page.apiJson = answer;
  page.apiFetch = async (path: string) => { const body = await answer(path); return { ok: true, json: async () => body }; };
  page.apiPost = async (path: string, body: Body) => {
    if (path === "/api/settings") {
      posts.push(JSON.stringify(body));
      if (failNext) { failNext = false; return { error: "Internal error" }; }
      await applySettings(JSON.parse(posts.at(-1)!) as Body);
    }
    return { ok: true, modelCount: cloud.length };
  };
  page.esc = (text: unknown) => String(text);
  page.alert = (text: string) => { if (!text.includes("Internal error")) throw new Error(`unexpected alert: ${text}`); };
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
    select: el("cfg-model-select"),
    input: el("cfg-model"),
    cached: () => JSON.parse(window.localStorage.getItem("lax_settings") || "{}") as Body,
    pick(value: string) {
      el("cfg-model-select").value = value;
      window.eval("document.getElementById('cfg-model-select').dispatchEvent(new Event('change'))");
    },
    /** Picks a provider without waiting for its list. */
    startProvider(id: string) {
      el("cfg-provider").value = id;
      window.eval(`onProviderChange(${JSON.stringify(id)})`);
    },
    async provider(id: string) { this.startProvider(id); await settle(); },
    failNextSave() { failNext = true; },
    /** The POST body as sent. */
    async save() { await window.eval("saveSettings()"); return posts.at(-1)!; },
  };
}

/** The whole POST, as the page sent it before this rule existed. */
const sent = (provider: string, model: string, after = "") =>
  `{"provider":"${provider}","model":"${model}","temperature":0.7,"maxIterations":160,"maxSubAgents":5,"requestTimeLimitMinutes":120,"compactAtPercent":90,"compactAtTokens":400000,"embeddingProvider":"ollama"${after}}`;

const saved = (settings: Body) => saveSettings(settings);
beforeEach(() => { setRuntimeConfig(loadConfig()); });

describe("the provider stays the same", () => {
  it.each<[string, LocalModels]>([
    ["Ollama is off", OLLAMA_OFF],
    ["Ollama has no models", downloaded()],
    ["Ollama has only other models", downloaded("qwen:14b", "mistral:7b")],
    ["the list is still loading", new Promise<never>(() => undefined)],
  ])("SAVE, twice, keeps the saved local model: %s", async (_when, local) => {
    saved({ provider: "local", model: "llama3:8b" });
    const page = await openSettings(local);
    for (let i = 0; i < 2; i++) {
      expect(await page.save()).toBe(sent("local", "llama3:8b"));
      expect(loadSettings()).toMatchObject({ provider: "local", model: "llama3:8b" });
      expect(page.cached().model).toBe("llama3:8b");
    }
    const reopened = await openSettings(downloaded("qwen:14b", "llama3:8b"));
    expect(reopened.select.value).toBe("llama3:8b");
  });

  // The list code keeps the saved model selected; these hold without it.
  it.each(["local", "ollama-cloud", "xai"])("%s: a blank list leaves the model out of the POST", async (provider) => {
    saved({ provider, model: "kept" });
    const page = await openSettings(OLLAMA_OFF);
    page.select.innerHTML = '<option value="">Loading...</option>';
    page.select.style.display = "";
    expect(await page.save()).toBe(sent(provider, "").replace('"model":"",', ""));
    expect(loadSettings()).toMatchObject({ provider, model: "kept" });
    expect(page.cached().model).toBe("kept");
  });

  it("another model picked from the list is saved", async () => {
    saved({ provider: "local", model: "llama3:8b" });
    const page = await openSettings(downloaded("qwen:14b", "mistral:7b"));
    page.pick("mistral:7b");
    expect(await page.save()).toBe(sent("local", "mistral:7b"));
    expect(loadSettings().model).toBe("mistral:7b");
    expect(page.cached().model).toBe("mistral:7b");
  });

  it("a custom model name the user emptied is saved empty", async () => {
    saved({ provider: "anthropic", model: "claude-private" });
    const page = await openSettings(OLLAMA_OFF);
    expect(page.input.style.display).toBe("");
    page.input.value = "";
    expect(await page.save()).toBe(sent("anthropic", ""));
  });
});

describe("the provider changes: the old provider's model does not go with it", () => {
  beforeEach(() => { saved({ provider: "anthropic", model: "claude-two" }); });

  it("to local with Ollama off: saved without a model, and the next open picks an installed one", async () => {
    const page = await openSettings(OLLAMA_OFF);
    await page.provider("local");
    expect(await page.save()).toBe(sent("local", ""));
    await page.save();
    expect(loadSettings()).toMatchObject({ provider: "local", model: "" });

    const reopened = await openSettings(downloaded("qwen:14b", "mistral:7b"));
    expect(reopened.select.value).toBe("qwen:14b");
    expect(await reopened.save()).toBe(sent("local", "qwen:14b"));
  });

  it("to local with Ollama on: the model the list selected is saved", async () => {
    const page = await openSettings(downloaded("qwen:14b", "mistral:7b"));
    await page.provider("local");
    expect(await page.save()).toBe(sent("local", "qwen:14b"));
  });

  it.each<[string, string | null]>([
    ["the saved model", null], ["a model picked but not saved", "claude-one"], ["an empty custom name", "__custom__"],
  ])("to Ollama Cloud before it is connected, leaving %s", async (_name, pick) => {
    const page = await openSettings(OLLAMA_OFF);
    if (pick) page.pick(pick);
    await page.provider("ollama-cloud");
    expect(await page.save()).toBe(sent("ollama-cloud", ""));
    expect((await openSettings(OLLAMA_OFF, ["big-one", "big-two"])).select.value).toBe("big-one");
  });

  it("a name typed into the new provider's name box is saved as typed", async () => {
    const page = await openSettings(OLLAMA_OFF);
    await page.provider("xai");
    page.pick("__custom__");
    page.input.value = "claude-two";
    expect(await page.save()).toBe(sent("xai", "claude-two"));
  });

  it("a SAVE that failed does not make the retry carry it over", async () => {
    const page = await openSettings(OLLAMA_OFF);
    await page.provider("local");
    page.failNextSave();
    await page.save();
    expect(page.cached()).toMatchObject({ provider: "anthropic", model: "claude-two" });
    expect(await page.save()).toBe(sent("local", ""));
    expect(loadSettings()).toMatchObject({ provider: "local", model: "" });
  });
});

it("SAVE before the new provider's list has replaced Ollama's does not post Ollama's model", async () => {
  saved({ provider: "local", model: "llama3:8b" });
  const page = await openSettings(downloaded("llama3:8b"));
  page.startProvider("xai");
  expect(page.select.value).toBe("llama3:8b");
  expect(await page.save()).toBe(sent("xai", ""));
});

describe("the other providers' SAVE is unchanged", () => {
  it.each<[string, Body, string]>([
    ["from the list", { provider: "anthropic", model: "claude-two" }, sent("anthropic", "claude-two")],
    ["custom model name", { provider: "xai", model: "grok-private" }, sent("xai", "grok-private")],
    ["nothing saved", { provider: "xai" }, sent("xai", "grok-one")],
    ["ollama-cloud", { provider: "ollama-cloud", model: "big-two" }, sent("ollama-cloud", "big-two")],
    ["custom endpoint", { provider: "custom", model: "mine", customBaseUrl: "https://models.example/v1" },
      sent("custom", "mine", ',"customBaseUrl":"https://models.example/v1"')],
  ])("%s", async (_name, settings, body) => {
    saved(settings);
    expect(await (await openSettings(OLLAMA_OFF, ["big-one", "big-two"])).save()).toBe(body);
  });

  it("ollama-cloud not connected keeps the saved model", async () => {
    saved({ provider: "ollama-cloud", model: "big-two" });
    expect(await (await openSettings(OLLAMA_OFF)).save()).toBe(sent("ollama-cloud", "big-two"));
  });

  it("a model box the user can see and emptied is saved empty", async () => {
    saved({ provider: "custom", model: "mine" });
    const page = await openSettings(OLLAMA_OFF);
    page.input.value = "";
    expect(await page.save()).toBe(sent("custom", ""));
  });
});
