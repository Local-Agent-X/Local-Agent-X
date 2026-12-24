// The Settings Model box for Ollama Cloud and local Ollama: a saved model the
// list does not hold stays selected and marked, and SAVE stores it. Runs the
// real page scripts on the real fields from app.html; only fetch is replaced,
// answering in the shapes of src/routes/settings/providers.ts
// (/api/providers) and local-runtimes.ts (/api/models/local, test-cloud).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const read = (file: string) => readFileSync(join(process.cwd(), "public", file), "utf-8");
const FIELDS = read("app.html").split("\n")
  .filter((line) => line.includes('id="cfg-provider"') || line.includes('id="cfg-model-select"')).join("\n");
const SCRIPTS = ["shared-escape", "shared-api", "provider-registry", "settings-providers", "settings-ollama", "settings-save-load"];

type Body = Record<string, unknown>;
type Reply = { status: number; body: unknown } | "offline";
const ok = (body: unknown): Reply => ({ status: 200, body });

const LANES = {
  "ollama-cloud": {
    path: "/api/providers",
    list: (names: string[]) => ok({ providers: [{ id: "ollama-cloud", name: "Ollama Turbo (cloud)", models: names, active: true }] }),
    error: { status: 500, body: { error: "Internal error" } } as Reply,
    reload: "document.getElementById('ollama-cloud-key').value = 'test-key'; connectOllamaCloud()",
  },
  local: {
    path: "/api/models/local",
    list: (names: string[]) => ok({ models: names.map((name) => ({ name, size: 2 * 1024 ** 3, modified: "2026-01-01" })) }),
    error: { status: 502, body: { error: "Ollama not running. Start it with: ollama serve" } } as Reply,
    reload: "document.querySelector('#ollama-status button').click()",
  },
};
type Lane = keyof typeof LANES;

async function openSettings(saved: Body, replies: Record<string, Reply>) {
  const window = new Window({ url: "http://127.0.0.1:7007", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  const page = window as unknown as Record<string, unknown>;
  const answers: Record<string, Reply> = {
    "/api/settings": ok(saved),
    "/api/providers/registry": ok({ providers: [{ id: "xai", defaultModel: "grok-one", chatModels: ["grok-one", "grok-two"] }] }),
    "/api/secrets": ok([]),
    "/api/ollama/test-cloud": ok({ ok: true, modelCount: 2, models: ["a", "b"] }),
    ...replies,
  };
  const delays: Record<string, number> = {};
  const posts: Body[] = [];
  page.API = "";
  page.AUTH_TOKEN = "t";
  page.fetch = async (path: string, opts: { method?: string; body?: string } = {}) => {
    const reply = answers[path];
    await new Promise((resolve) => setTimeout(resolve, delays[path] ?? 3));
    if (!reply) throw new Error(`unexpected request: ${path}`);
    if (reply === "offline") throw new TypeError("Failed to fetch");
    if (path === "/api/settings" && opts.method === "POST") {
      posts.push(JSON.parse(opts.body ?? "{}"));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
  };
  page.alert = (text: string) => { throw new Error(`unexpected alert: ${text}`); };
  for (const other of ["onEmbProviderChange", "checkSyncStatus", "saveSyncConfig"]) page[other] = () => undefined;
  window.document.body.innerHTML = `${FIELDS}<div id="ollama-cloud-card"><span id="ollama-cloud-status"></span>
    <input id="ollama-cloud-key"><button id="btn-ollama-cloud-connect"></button></div>`;
  for (const script of SCRIPTS) window.eval(read(`js/${script}.js`));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const run = async (code: string) => { window.eval(code); await settle(); };
  await run("loadSettings()");

  const select = window.document.getElementById("cfg-model-select") as unknown as HTMLSelectElement;
  return {
    window, select, answers, delays, run,
    options: () => [...select.options].map((o) => [o.value, o.textContent]),
    label: () => select.options[select.selectedIndex]?.textContent,
    pick(value: string) { select.value = value; select.dispatchEvent(new window.Event("change") as unknown as Event); },
    async switchTo(provider: string) {
      (window.document.getElementById("cfg-provider") as unknown as HTMLSelectElement).value = provider;
      await run(`onProviderChange(${JSON.stringify(provider)})`);
    },
    async save() { await window.eval("saveSettings()"); return posts.at(-1); },
  };
}

describe.each(Object.keys(LANES) as Lane[])("the Model box on %s", (provider) => {
  const lane = LANES[provider];
  const open = (model: string | undefined, reply: Reply) => openSettings({ provider, model }, { [lane.path]: reply });
  const size = provider === "local" ? " (2.0 GB)" : "";

  it("keeps a saved model that is gone from the list, marked, and SAVE stores it", async () => {
    const page = await open("gpt-oss:120b", lane.list(["a", "b"]));
    expect(page.select.value).toBe("gpt-oss:120b");
    expect(page.label()).toBe("gpt-oss:120b (not in your list)");
    expect(page.options().map(([value]) => value).sort()).toEqual(["a", "b", "gpt-oss:120b"]);
    expect(await page.save()).toMatchObject({ provider, model: "gpt-oss:120b" });
  });

  it.each([["an error reply", lane.error], ["no reply", "offline" as Reply]])("keeps the saved model on %s and says the list did not load", async (_name, reply) => {
    const page = await open("gpt-oss:120b", reply);
    expect(page.options()).toEqual([["gpt-oss:120b", "gpt-oss:120b (list could not be loaded)"]]);
    expect(await page.save()).toMatchObject({ provider, model: "gpt-oss:120b" });
  });

  it("keeps the saved model when the list comes back empty", async () => {
    const page = await open("gpt-oss:120b", lane.list([]));
    expect(page.options()).toHaveLength(1);
    expect(page.select.value).toBe("gpt-oss:120b");
    expect(page.label()).not.toBe("gpt-oss:120b");
    expect(await page.save()).toMatchObject({ provider, model: "gpt-oss:120b" });
  });

  it("selects a saved model the list holds, unmarked", async () => {
    const page = await open("b", lane.list(["a", "b"]));
    expect(page.options()).toEqual([["a", `a${size}`], ["b", `b${size}`]]);
    expect(page.select.value).toBe("b");
    expect(await page.save()).toMatchObject({ provider, model: "b" });
  });

  it("starts on the first model when none is saved", async () => {
    const page = await open(undefined, lane.list(["a", "b"]));
    expect(page.select.value).toBe("a");
  });

  it("stores another model the user picks", async () => {
    const page = await open("gpt-oss:120b", lane.list(["a", "b"]));
    page.pick("b");
    expect(await page.save()).toMatchObject({ provider, model: "b" });
  });

  it("an unsaved pick survives a list reload, also when the new list lacks it", async () => {
    const page = await open("a", lane.list(["a", "b"]));
    page.pick("b");
    await page.run(lane.reload);
    expect(page.options()).toHaveLength(2);
    expect(page.select.value).toBe("b");
    page.answers[lane.path] = lane.list(["a", "c"]);
    await page.run(lane.reload);
    expect(page.label()).toBe("b (not in your list)");
    expect(await page.save()).toMatchObject({ provider, model: "b" });
  });

  it("opening Settings again shows a model saved elsewhere meanwhile", async () => {
    const page = await open("a", lane.list(["a", "b"]));
    page.answers["/api/settings"] = ok({ provider, model: "b" });
    await page.run("loadSettings()");
    expect(page.select.value).toBe("b");
  });

  it("a model name is text, never markup", async () => {
    const evil = '"><img src=x onerror=1>';
    const page = await open(evil, lane.list([`${evil}2`, "b"]));
    expect(page.window.document.querySelectorAll("img")).toHaveLength(0);
    expect(page.select.value).toBe(evil);
    expect(page.label()).toBe(`${evil} (not in your list)`);
    expect(await page.save()).toMatchObject({ model: evil });
  });

  it("does not carry another provider's saved model into this list", async () => {
    const page = await openSettings({ provider: "xai", model: "grok-two" }, { [lane.path]: lane.list(["a", "b"]) });
    await page.switchTo(provider);
    expect(page.options()).toEqual([["a", `a${size}`], ["b", `b${size}`]]);
    expect(page.select.value).toBe("a");
  });

  it("SAVE while the list is still loading keeps the saved model", async () => {
    const page = await open("gpt-oss:120b", lane.list(["a", "b"]));
    page.delays[lane.path] = 40;
    page.window.eval(`onProviderChange(${JSON.stringify(provider)}, true)`);
    expect(await page.save()).toMatchObject({ provider, model: "gpt-oss:120b" });
  });

  it("a list that arrives after the provider changed does not replace the new one", async () => {
    const page = await open("a", lane.list(["a", "b"]));
    page.delays[lane.path] = 40;
    page.window.eval(`onProviderChange(${JSON.stringify(provider)}, true)`);
    await page.switchTo("xai");
    expect(page.select.value).toBe("grok-one");
  });
});
