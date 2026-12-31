// The user's words are judged by the model of the chat they are in, not the one the settings
// name: a chat pinned to a model on this machine sends nothing to a cloud one, and whether a
// model is trusted with it is read of the model that is asked.
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "lax-owner-now-says-"));
const before = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;
afterAll(() => {
  if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before;
  rmSync(dataDir, { recursive: true, force: true });
});

const OPUS = { provider: "anthropic", model: "claude-opus-5-6" } as const;
const SMALL = { provider: "local", model: "qwen3:8b" } as const;
let settings: Record<string, unknown> = {};
let signedIn = new Set<string>();
let sent: string[] = [];
const answer = JSON.stringify({ answers: [{ n: 1, speaker: "the user", mood: "holds now", before: "no longer holds", quote: "back to tea" }] });

vi.mock("../settings.js", async (original) => ({ ...(await original<typeof import("../settings.js")>()), loadSettings: () => settings }));
vi.mock("../auth/resolve.js", async (original) => ({ ...(await original<typeof import("../auth/resolve.js")>()), resolveCredential: async (provider: string) => (signedIn.has(provider) ? { provider, credential: "k", source: "env" } : null) }));
vi.mock("../secrets.js", async (original) => ({ ...(await original<typeof import("../secrets.js")>()), getSecretsStoreSingleton: () => ({ get: () => undefined }) }));
vi.mock("../providers/credential-reroute.js", () => ({ rerouteToCredentialedProvider: () => ({ provider: [...signedIn][0] ?? "" }) }));
vi.mock("../anthropic-client/oauth-direct.js", () => ({ resolveWrappedDirectToken: async () => null }));
vi.mock("../anthropic-client/index.js", () => ({
  streamAnthropicResponse: async function* ({ model }: { model: string }) { sent.push(`anthropic ${model}`); yield { type: "text", delta: answer }; yield { type: "done", stopReason: "end_turn" }; },
}));
vi.mock("../codex-client/index.js", () => ({
  streamCodexResponse: async function* ({ model }: { model: string }) { sent.push(`codex ${model}`); yield { type: "text", delta: answer }; yield { type: "done", stopReason: "end_turn" }; },
}));
vi.mock("../llm-dispatch.js", () => ({ dispatch: async ({ provider }: { provider: string }) => { sent.push(provider); return answer; } }));

const { sessionModelPins } = await import("../session/model-pin.js");
const { resetClassifierBreakers } = await import("./classify-with-llm.js");
const { askWhatOwnerNowSays } = await import("./owner-now-says.js");
const ask = (chat: string) => askWhatOwnerNowSays({ chat, message: "actually, back to tea", userName: "Peter", earlier: [], questions: [{ statement: "User prefers tea" }] });

beforeEach(() => { resetClassifierBreakers(); [settings, signedIn, sent] = [{ ...OPUS }, new Set(["anthropic"]), []]; });

it("a chat pinned to a small local model asks nobody, whatever the settings name", async () => {
  sessionModelPins().set("chat-local", SMALL);
  expect(await ask("chat-local")).toBeNull();
  expect(sent).toEqual([]);
});

it("a chat pinned to a strong model asks that one, though the settings name a small local one", async () => {
  settings = { ...SMALL };
  sessionModelPins().set("chat-strong", OPUS);
  expect(await ask("chat-strong")).toEqual([{ clear: true, quote: "back to tea" }]);
  expect(sent).toEqual([`anthropic ${OPUS.model}`]);
});

it("a chat with no pin runs on the settings' model, and so does this", async () => {
  expect(await ask("chat-plain")).not.toBeNull();
  expect(sent).toEqual([`anthropic ${OPUS.model}`]);
  settings = { ...SMALL };
  expect(await ask("chat-plain")).toBeNull();
  expect(sent).toHaveLength(1);
});

it("a chat pinned to a provider that is not signed in asks no other", async () => {
  sessionModelPins().set("chat-codex", { provider: "codex", model: "gpt-6.2-sol" });
  expect(await ask("chat-codex")).toBeNull();
  expect(sent).toEqual([]);
});
