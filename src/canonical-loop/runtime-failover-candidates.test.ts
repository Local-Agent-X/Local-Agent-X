// In local-only mode a failed background job may only move to a model on this
// computer: moving it anywhere else sends its conversation off the machine.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig, loadConfig, reloadRuntimeConfig, saveConfig } from "../config.js";
import { invalidateLocalRuntimes, restoreProjectedLocalRuntime } from "../local-runtimes/cache.js";
import type { ExactDelegatedRuntimeDescriptor, Op } from "../ops/types.js";
import { PROVIDER_IDS } from "../providers/provider-ids.js";
import { SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { loadSettings, saveSettings, setSetting } from "../settings.js";
// Loaded on demand by the code under test; loading it here keeps several
// seconds of cold module load out of the first case's time limit.
import "./adapters/openai-compat.js";
import { enumerateFailoverCandidates, failoverProviderAllowed } from "./runtime-failover-candidates.js";

const REMOTE_ENDPOINT = "https://models.example.com/v1";
const LAN_ENDPOINT = "http://192.168.1.20:8000/v1";
const LOOPBACK_ENDPOINT = "http://127.0.0.1:18080/v1";
const DEFAULT_OLLAMA = "http://127.0.0.1:11434";

// A key exported on the machine running the tests must not add a candidate.
const CREDENTIAL_ENV = [
  "ANTHROPIC_OAUTH_TOKEN", "XAI_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY",
  "CEREBRAS_API_KEY", "OLLAMA_CLOUD_API_KEY", "LAX_OLLAMA_URL",
];

const op = { id: "op_failover_candidates_unit", lane: "background" } as Op;
const current = { sessionId: "session-unit" } as ExactDelegatedRuntimeDescriptor;

let dir: string;
let savedSettings: Record<string, unknown>;

/** Store the choices where the app stores them, then load them as it does. */
function choose(choice: { localOnlyMode: boolean; customBaseUrl?: string; ollamaUrl?: string }): void {
  saveConfig({
    ...getRuntimeConfig(),
    localOnlyMode: choice.localOnlyMode,
    ollamaUrl: choice.ollamaUrl ?? DEFAULT_OLLAMA,
  });
  reloadRuntimeConfig(loadConfig());
  setSetting("customBaseUrl", choice.customBaseUrl ?? "");
}

async function candidateProviders(): Promise<string[]> {
  const candidates = await enumerateFailoverCandidates(op, current, new Set());
  return candidates.map(candidate => candidate.descriptor.provider);
}

beforeAll(() => {
  for (const name of CREDENTIAL_ENV) vi.stubEnv(name, undefined);
  vi.stubEnv("LAX_DISABLE_OS_KEYCHAIN", "1");
  dir = mkdtempSync(join(tmpdir(), "lax-failover-candidates-"));
  const secrets = new SecretsStore(join(dir, "vault"));
  secrets.set("CUSTOM_API_KEY", "made-up-custom-key");
  secrets.set("ANTHROPIC_API_KEY", "made-up-anthropic-key");
  setSecretsStoreSingleton(secrets);
});

beforeEach(() => {
  savedSettings = { ...loadSettings() };
  const file = join(dir, "runtime.json");
  writeFileSync(file, JSON.stringify({
    kind: "openai-compat", id: "openai-compat@127.0.0.1:18081", label: "Local server",
    endpoint: { baseUrl: "http://127.0.0.1:18081", origin: "manual" }, chatBaseUrl: "http://127.0.0.1:18081/v1",
    models: [{ id: "unit-local-model", contextWindow: 32_768, tools: true }], refreshedAt: 1,
  }));
  restoreProjectedLocalRuntime(file);
});

afterEach(() => {
  choose({ localOnlyMode: false });
  saveSettings(savedSettings);
  invalidateLocalRuntimes();
});

afterAll(() => {
  setSecretsStoreSingleton(null as unknown as SecretsStore);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("where a failed background job may move", () => {
  it("offers the cloud provider and the remote custom endpoint with local-only mode off", async () => {
    choose({ localOnlyMode: false, customBaseUrl: REMOTE_ENDPOINT });
    expect(await candidateProviders()).toEqual(["anthropic-api", "local", "custom"]);
  });

  it.each([
    ["on the internet", REMOTE_ENDPOINT],
    ["on another machine on the home network", LAN_ENDPOINT],
  ])("offers only the local runtime in local-only mode when the custom endpoint is %s", async (_where, url) => {
    choose({ localOnlyMode: true, customBaseUrl: url });
    expect(await candidateProviders()).toEqual(["local"]);
  });

  it("still offers a custom endpoint on this computer in local-only mode", async () => {
    choose({ localOnlyMode: true, customBaseUrl: LOOPBACK_ENDPOINT });
    expect(await candidateProviders()).toEqual(["local", "custom"]);
  });
});

describe("failoverProviderAllowed", () => {
  it("allows every provider with local-only mode off", () => {
    choose({ localOnlyMode: false, customBaseUrl: REMOTE_ENDPOINT });
    expect(PROVIDER_IDS.filter(failoverProviderAllowed)).toEqual([...PROVIDER_IDS]);
  });

  it("allows only the local runtime in local-only mode when the custom endpoint is remote", () => {
    choose({ localOnlyMode: true, customBaseUrl: REMOTE_ENDPOINT });
    expect(PROVIDER_IDS.filter(failoverProviderAllowed)).toEqual(["local"]);
  });

  it("allows a custom endpoint on this computer in local-only mode, and no cloud provider", () => {
    choose({ localOnlyMode: true, customBaseUrl: LOOPBACK_ENDPOINT });
    expect(PROVIDER_IDS.filter(failoverProviderAllowed)).toEqual(["local", "custom"]);
  });

  it("refuses the local provider in local-only mode when its Ollama address is another machine", () => {
    choose({ localOnlyMode: true, ollamaUrl: "http://192.168.1.20:11434" });
    expect(failoverProviderAllowed("local")).toBe(false);
  });
});
