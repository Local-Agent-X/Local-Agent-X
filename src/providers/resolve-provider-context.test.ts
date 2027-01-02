/**
 * Which provider side work runs on. Settings may select one with no usable
 * credential while another IS credentialed. Side work used to follow the chat
 * resolver's reroute to that other one (2026-07), because chat kept working
 * there and its classifiers silently died. Chat now refuses such a turn, and
 * the owner's rule is no silent switch of provider, side work included: it does
 * not run, and the user is told.
 *
 * Contract pinned here:
 *   - selected provider credentialed → byte-identical to the old behavior
 *     (provider + credential + settings model passed through)
 *   - selected provider uncredentialed → null, whatever else is credentialed,
 *     and the user told, except when only the network is at fault
 *   - nothing ever selected → the provider the chat resolver would pick
 *     (shared chain: xai → anthropic → codex), with no model
 *   - NO provider credentialed → null (unchanged)
 *   - local needs no credential, and a stored "ollama" is local
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SecretsStore } from "../secrets.js";

// Providers whose sync hasCredential() probe reports presence.
const credsPresent = new Set<string>();
// Providers whose async resolveCredential() yields a usable key.
const resolvable = new Map<string, string>();
let savedSettings: Record<string, unknown> = {};
let secretsSingleton: SecretsStore | null =
  { get: () => undefined } as unknown as SecretsStore;

vi.mock("../settings.js", () => ({
  loadSettings: () => savedSettings,
  getSetting: () => undefined,
}));

vi.mock("../auth/resolve.js", () => ({
  resolveCredential: vi.fn(async (provider: string) => {
    const credential = resolvable.get(provider);
    return credential
      ? { provider, credential, source: "secrets-store" as const }
      : null;
  }),
}));

vi.mock("../secrets.js", () => ({
  getSecretsStoreSingleton: () => secretsSingleton,
}));

vi.mock("./registry.js", () => {
  const ids = [
    "anthropic", "anthropic-api", "codex", "xai", "openai", "gemini",
    "ollama-cloud", "custom", "local",
  ];
  const PROVIDERS: Record<string, { auth: { hasCredential: () => boolean } }> = {};
  for (const id of ids) {
    PROVIDERS[id] = { auth: { hasCredential: () => credsPresent.has(id) } };
  }
  return { PROVIDERS };
});

const told = vi.hoisted(() => [] as string[]);
vi.mock("./waiting-work.js", () => ({ tellWorkWaits: (id: string) => { told.push(id); } }));

const { renewalFailed, renewalStarts } = await import("../auth/renewal-interrupted.js");
const { runForSession } = await import("../session/private-session.js");
const { sessionModelPins } = await import("../session/model-pin.js");
const { resolveProviderContext } = await import("./resolve-provider-context.js");

beforeEach(() => {
  credsPresent.clear();
  resolvable.clear();
  told.length = 0;
  savedSettings = {};
  secretsSingleton = { get: () => undefined } as unknown as SecretsStore;
});

describe("resolveProviderContext — credentialed selected provider (pinned unchanged)", () => {
  it("returns the selected provider, its credential, and the settings model as-is", async () => {
    savedSettings = { provider: "codex", model: "gpt-5.5" };
    resolvable.set("codex", "key-codex");

    const ctx = await resolveProviderContext();
    expect(ctx).toEqual({ provider: "codex", apiKey: "key-codex", model: "gpt-5.5" });
  });

  it.each(["ollama", "local"])("a stored %s is local, which needs no credential", async (stored) => {
    savedSettings = { provider: stored, model: "llama3:8b" };
    const ctx = await resolveProviderContext();
    expect(ctx).toEqual({ provider: "local", apiKey: "ollama", model: "llama3:8b" });
  });
});

describe("resolveProviderContext — nothing was ever selected", () => {
  it("is the provider the chat resolver would pick, without a model saved for no provider", async () => {
    savedSettings = { model: "gpt-5.5" };
    credsPresent.add("codex");
    resolvable.set("codex", "key-codex");
    expect(await resolveProviderContext()).toEqual({ provider: "codex", apiKey: "key-codex", model: "" });
    expect(told).toEqual([]);
  });

  it("mirrors the chat fallback priority (xai first)", async () => {
    for (const id of ["codex", "xai"]) { credsPresent.add(id); resolvable.set(id, `key-${id}`); }
    expect(await resolveProviderContext()).toMatchObject({ provider: "xai", apiKey: "key-xai" });
  });

  it("returns null when NO provider is credentialed", async () => {
    expect(await resolveProviderContext()).toBeNull();
  });

  it("returns null when the fallback probe passes but its credential does not resolve", async () => {
    credsPresent.add("codex");
    expect(await resolveProviderContext()).toBeNull();
  });

  it("returns null (no reroute probe) when the secrets vault has not booted", async () => {
    credsPresent.add("codex");
    resolvable.set("codex", "key-codex");
    secretsSingleton = null;
    expect(await resolveProviderContext()).toBeNull();
  });
});

describe("resolveProviderContext — a selected provider with no credential", () => {
  const SELECTABLE = ["anthropic", "anthropic-api", "codex", "xai", "openai", "gemini", "ollama-cloud", "custom"];
  const connectAllBut = (selected: string) => {
    for (const other of SELECTABLE.filter((id) => id !== selected)) { credsPresent.add(other); resolvable.set(other, `key-${other}`); }
  };

  it.each(SELECTABLE)("%s: side work runs on no other provider, and the user is told", async (selected) => {
    savedSettings = { provider: selected, model: "m" };
    connectAllBut(selected);
    expect(await resolveProviderContext()).toBeNull();
    expect(told).toEqual([selected]);
  });

  it("is told to nobody when only the network kept its sign-in from being renewed", async () => {
    savedSettings = { provider: "codex", model: "m" };
    connectAllBut("codex");
    renewalFailed("codex", new TypeError("fetch failed"));
    expect(await resolveProviderContext()).toBeNull();
    renewalStarts("codex");
    expect(told).toEqual([]);
  });

  it("follows chat in refusing a provider LAX does not have: null, never another provider", async () => {
    savedSettings = { provider: "cerebras", model: "gpt-oss-120b" };
    credsPresent.add("anthropic");
    resolvable.set("anthropic", "key-anthropic");
    expect(await resolveProviderContext()).toBeNull();
  });
});

describe("resolveProviderContext — the chat the work is for", () => {
  const inChat = <T,>(id: string, fn: () => T) => runForSession(id, fn);

  it("keeps a pinned chat's side work on its own provider while the selected one is signed out", async () => {
    savedSettings = { provider: "anthropic", model: "claude" };
    resolvable.set("codex", "key-codex");
    sessionModelPins().set("chat-pinned", { provider: "codex", model: "gpt-6" });
    const own = { provider: "codex", apiKey: "key-codex", model: "gpt-6" };
    expect(await inChat("chat-pinned", () => resolveProviderContext())).toEqual(own);
    // A run that chat started has no pin of its own, and follows it.
    expect(await inChat("chat-pinned", () => inChat("agent-1", () => resolveProviderContext()))).toEqual(own);
    expect(told).toEqual([]);
    expect(await inChat("chat-unpinned", () => resolveProviderContext())).toBeNull();
  });

  it("is refused for a chat whose own pinned provider is signed out, whatever is selected", async () => {
    savedSettings = { provider: "anthropic", model: "claude" };
    resolvable.set("anthropic", "key-anthropic");
    sessionModelPins().set("chat-lost", { provider: "xai", model: "grok" });
    expect(await inChat("chat-lost", () => resolveProviderContext())).toBeNull();
    expect(told).toEqual(["xai"]);
    expect(await resolveProviderContext()).toMatchObject({ provider: "anthropic" });
  });
});
