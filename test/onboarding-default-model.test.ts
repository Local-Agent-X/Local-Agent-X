// The model the first-run wizard starts a user on (public/js/settings-onboarding.js):
// each lane's own declared default, read from the provider registry the page
// already loads, with the real registry behind the faked endpoint. A copy of the
// defaults kept in the wizard had fallen behind, down to a model a ChatGPT plan
// refuses.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { PROVIDERS, providerRegistryView } from "../src/providers/registry.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";

const read = (file: string) => readFileSync(join(process.cwd(), "public", "js", file), "utf-8");

async function finish(provider: string, opts: { registryDown?: boolean; before?: Record<string, string> } = {}) {
  const window = new Window({ url: "http://127.0.0.1" });
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiFetch = vi.fn(async (path: string) => {
    if (path !== "/api/providers/registry") return { json: async () => ({}) };
    if (opts.registryDown) throw new Error("unreachable");
    return { json: async () => ({ providers: PROVIDER_IDS.map((id) => providerRegistryView(id)) }) };
  });
  const apiPost = vi.fn(async () => ({ ok: true }));
  runtime.apiPost = apiPost;
  runtime.newChat = vi.fn();
  if (opts.before) window.localStorage.setItem("lax_settings", JSON.stringify(opts.before));
  window.document.body.innerHTML = '<input id="ob-api-key" value="a-key"><div id="ob-connect-status"></div>';
  window.eval(read("provider-registry.js"));
  window.eval(read("settings-onboarding.js"));
  // The connect step is what names the lane the wizard finishes on.
  await window.eval(`onboardSaveKey(${JSON.stringify(provider)}, "A_KEY")`);
  await window.eval("finishOnboarding()");
  const saved = JSON.parse(window.localStorage.getItem("lax_settings") ?? "{}") as { provider?: string; model?: string };
  const posted = apiPost.mock.calls.find((c) => (c as unknown[])[0] === "/api/settings")?.[1] as { provider?: string; model?: string } | undefined;
  return { saved, posted };
}

const OWN_MODELS: ProviderId[] = ["local", "custom", "ollama-cloud"];

describe("the model onboarding starts a user on", () => {
  it.each(PROVIDER_IDS.filter((id) => !OWN_MODELS.includes(id)))("is %s's own declared default, which it serves", async (id) => {
    const { saved, posted } = await finish(id, { before: { model: "a-model-from-before" } });
    expect(saved).toMatchObject({ provider: id, model: PROVIDERS[id].defaultModel });
    expect(posted).toEqual({ provider: id, model: PROVIDERS[id].defaultModel });
    expect(PROVIDERS[id].models).toContain(PROVIDERS[id].defaultModel);
  });

  it("starts a ChatGPT plan on a model the plan serves, not one it refuses", async () => {
    const { saved } = await finish("codex");
    expect(saved.model).not.toBe("gpt-5.5");
    expect(saved.model).toBe(PROVIDERS.codex.defaultModel);
  });

  it.each(OWN_MODELS)("picks no model on %s, whose models are the user's own", async (id) => {
    const { saved } = await finish(id, { before: { model: "llama3.3:70b" } });
    expect(saved).toEqual({ provider: id, model: "llama3.3:70b" });
  });

  it("still finishes when the registry can't be read, leaving the model for the server to default", async () => {
    const { saved, posted } = await finish("gemini", { registryDown: true, before: { model: "a-model-from-before" } });
    expect(saved.provider).toBe("gemini");
    expect(posted?.provider).toBe("gemini");
  });
});
