// A chat's last turn that no provider could be asked about survives a restart as two ids, and is
// read back from the chat's own saved transcript, unless anything from outside was read since.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { EndOfTurnContext } from "./end-of-turn-write.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("./end-of-turn-write.js", () => ({ runEndOfTurnMemoryWrite: run }));

const CHAT = "chat-held";
const SAID = "Remember that I take my coffee black.";
const memory = { name: "memory" } as never;
let dir: string;

const call = (name: string, result: string): ChatCompletionMessageParam[] => [
  { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", content: result },
];
const turn = (...between: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] =>
  [{ role: "user", content: SAID }, ...between, { role: "assistant", content: "Noted." }];

/** A process: nothing it remembers outlives it. */
async function start() {
  vi.resetModules();
  const { SessionStore } = await import("./session-store.js");
  const coalescer = await import("./extraction-coalescer.js");
  const { boostNudgePriority } = await import("./curate-nudge.js");
  const { recordExternalIngestion } = await import("../data-lineage/external.js");
  const store = new SessionStore(dir);
  const settle = () => coalescer.drainPendingExtractions(2000);
  return {
    recordExternalIngestion, settle,
    save: (messages: ChatCompletionMessageParam[]) => store.save({ id: CHAT, title: "t", messages, createdAt: 1, updatedAt: 2 }),
    async finish(rows: ChatCompletionMessageParam[] | null, over: Partial<EndOfTurnContext> = {}) {
      boostNudgePriority(CHAT, "explicit-remember");
      coalescer.requestEndOfTurnExtraction({ sessionId: CHAT, userMessage: SAID, assistantReply: "Noted.", turnMessages: rows as never, memory, ...over });
      await settle();
    },
    async retry() { coalescer.retryHeldExtractions({ load: (id) => store.load(id), memory }); await settle(); },
  };
}

/** What the next start of the app writes of a turn held in this one. */
async function afterRestart(rows: ChatCompletionMessageParam[], over: Partial<EndOfTurnContext> = {}, later: ChatCompletionMessageParam[] = []): Promise<EndOfTurnContext[]> {
  const first = await start();
  first.save(rows);
  await first.finish(rows, over);
  if (later.length > 0) first.save([...rows, ...later]);
  run.mockClear();
  run.mockResolvedValue("completed");
  const second = await start();
  await second.retry();
  await second.retry();
  return run.mock.calls.map(([ctx]) => ctx as EndOfTurnContext);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-held-turns-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  run.mockReset().mockResolvedValue("unavailable");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

it("is redone once after a restart, with its tool rows, from ids alone", async () => {
  const rows = turn(...call("read_file", "the list"));
  const first = await start();
  first.save(rows);
  await first.finish(rows);
  const kept = readFileSync(join(dir, "waiting-work.json"), "utf-8");
  expect(kept).toContain(CHAT);
  expect(kept).not.toContain("coffee");

  const redone = await afterRestart(rows);
  expect(redone).toHaveLength(1);
  expect(redone[0]).toMatchObject({ sessionId: CHAT, userMessage: SAID, assistantReply: "Noted." });
  expect(redone[0].turnMessages).toHaveLength(4);
});

it("still waits after a restart that finds no provider either", async () => {
  const rows = turn();
  const first = await start();
  first.save(rows);
  await first.finish(rows);
  await (await start()).retry();
  expect(run).toHaveBeenCalledTimes(2);
  expect(await afterRestart(rows)).toHaveLength(1);
});

it("is not redone when the turn, or one after it, read something from outside", async () => {
  expect(await afterRestart(turn(...call("web_fetch", "a page")))).toEqual([]);
  run.mockResolvedValue("unavailable");
  expect(await afterRestart(turn(), {}, turn(...call("web_fetch", "a page")))).toEqual([]);
});

it("is not kept when the chat had read something from outside before, or its rows are unknown", async () => {
  const rows = turn();
  const first = await start();
  first.recordExternalIngestion(CHAT);
  first.save(rows);
  await first.finish(rows);
  run.mockClear();
  await (await start()).retry();
  expect(run).not.toHaveBeenCalled();
  expect(await afterRestart(rows, { turnMessages: null })).toEqual([]);
});

it("is not kept when the chat's row says more than what the user typed", async () => {
  expect(await afterRestart([{ role: "user", content: `${SAID}\n\n[file] someone else's words` }, { role: "assistant", content: "Noted." }])).toEqual([]);
});
