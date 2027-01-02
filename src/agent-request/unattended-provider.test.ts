// The provider chosen for work nobody watches binds it, for every provider: with its
// credential gone and every other connected, the real resolver's answer runs nothing.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ settings: {} as Record<string, unknown>, connected: new Set<string>() }));
vi.mock("../settings.js", async (importOriginal) => ({
  ...(await importOriginal<object>()), loadSettings: () => held.settings, getSetting: (key: string) => held.settings[key],
}));
vi.mock("../auth/resolve.js", () => ({
  resolveCredential: async (id: string) => (held.connected.has(id) ? { credential: `key-${id}`, source: "secrets-store" } : null),
}));
vi.mock("../providers/model-catalog.js", async (importOriginal) => ({ ...(await importOriginal<object>()), providerServesModel: () => true }));
vi.mock("../ollama-cloud.js", async (importOriginal) => ({ ...(await importOriginal<object>()), fetchLocalOllamaTags: async () => ({ reachable: false, models: [] }) }));

import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { PROVIDERS } from "../providers/registry.js";
import type { LAXConfig } from "../types.js";
import type { SecretsStore } from "../secrets.js";
import { resolveProvider } from "./resolve-provider.js";
import { onChosenProvider, resolveWorkerProvider } from "./unattended-provider.js";

const config = { model: "", ollamaUrl: "http://127.0.0.1:1" } as unknown as LAXConfig;
const store = { get: () => undefined } as unknown as SecretsStore;
const NEEDS_CREDENTIAL = PROVIDER_IDS.filter((id) => id !== "local"); // local runs on this computer

beforeEach(() => {
  held.settings = {};
  held.connected = new Set<string>(PROVIDER_IDS);
  for (const id of PROVIDER_IDS) vi.spyOn(PROVIDERS[id].auth, "hasCredential").mockImplementation(() => held.connected.has(id));
});

describe.each(NEEDS_CREDENTIAL)("%s, signed out while every other is connected", (id: ProviderId) => {
  const refused = `${PROVIDERS[id].label} isn't connected`;
  beforeEach(() => { held.connected.delete(id); });

  it("runs nothing when it is the provider in settings", async () => {
    held.settings = { provider: id, model: "m" };
    expect(() => onChosenProvider({ provider: id, apiKey: "" })).toThrow(refused);
    const resolved = await resolveProvider(config, store, ".");
    expect(() => onChosenProvider(resolved)).toThrow(refused);
    await expect(resolveWorkerProvider(config, store, ".", {})).rejects.toThrow(refused);
  });

  it("runs nothing when it was picked for the work", async () => {
    held.settings = { provider: PROVIDER_IDS.find((other) => other !== id && other !== "local")!, model: "m" };
    const resolved = await resolveProvider(config, store, ".", id, "m");
    expect(() => onChosenProvider(resolved)).toThrow(refused);
    await expect(resolveWorkerProvider(config, store, ".", { pin: { provider: id, model: "m" } })).rejects.toThrow(refused);
  });

  it("as a model's suggestion, leaves the work on the provider in settings", async () => {
    const chosen = id === "gemini" ? "openai" : "gemini";
    held.settings = { provider: chosen, model: "m" };
    expect(await resolveWorkerProvider(config, store, ".", { hint: id })).toMatchObject({ provider: chosen, apiKey: `key-${chosen}` });
    held.connected.delete(chosen);
    await expect(resolveWorkerProvider(config, store, ".", { hint: id })).rejects.toThrow(`${PROVIDERS[chosen].label} isn't connected`);
  });
});

it.each(NEEDS_CREDENTIAL)("%s, connected, is what runs", async (id) => {
  held.settings = { provider: id, model: "m" };
  const resolved = await resolveProvider(config, store, ".");
  expect(onChosenProvider(resolved)).toMatchObject({ provider: id, apiKey: `key-${id}` });
});

/** Callers that do not pass what they resolved straight through onChosenProvider, and why. */
const OTHERWISE: Record<string, string> = {
  "src/agent-request/unattended-provider.ts": "is the rule",
  "src/agent-request/prepare-request.ts": "hands the switch on to its caller, which is held to this too",
  "src/routes/chat/run-chat-turn/prepare-and-route.ts": "the orchestrator refuses the turn (sign-in-refusal.ts)",
  "src/canonical-loop/worker-op-runtime.ts": "says a pinned chat's pass stays on the chat's provider first, then passes it through",
  "src/server/background-jobs/review-fork.ts": "judges a pass that must stay on this machine first, then passes it through",
};

it("every caller refuses a provider it was not given", () => {
  const loose: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.ts$/.test(entry.name) && !/\.(test|test-helper)\.ts$/.test(entry.name) && !(path in OTHERWISE)) {
        const text = readFileSync(join(process.cwd(), path), "utf8");
        for (const call of text.matchAll(/(.{0,24})(?<!function )\b(?:resolveProvider|prepareAgentRequest)\(/g)) {
          if (!call[1]!.endsWith("onChosenProvider(await ")) loose.push(`${path}: ${call[0]}`);
        }
      }
    }
  };
  walk("src");
  expect(loose).toEqual([]);
});
