// A finished run drops the copy of the chat it was handed and keeps what it
// did. A run still in flight keeps everything: the loop rebuilds each request
// from that copy.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../ops/types.js";
import type { PreparedAgentRequest } from "../agent-request/types.js";

// op-store binds its folder from the data dir at import, so the override must
// be in place before the dynamic imports below.
const prevLaxDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-finished-op-history-"));
process.env.LAX_DATA_DIR = dataDir;
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const { writeOp } = await import("../ops/op-store.js");
const { seedOpMessages } = await import("./chat-runner/seed-messages.js");
const { appendOpMessage, readOpMessages } = await import("./store.js");
const { opMessagesPath } = await import("./schema.js");
const { isSeededHistoryRow } = await import("./public/message-ids.js");
const { dropReplayedHistory, dropFinishedRunsReplayedHistory } = await import("./finished-op-history.js");

const chat: ChatCompletionMessageParam[] = [
  { role: "user", content: "build me a calendar" },
  { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "write", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "call_1", content: "Wrote 120 bytes" },
  { role: "assistant", content: "Done: /apps/calendar/" },
];

function mkOp(id: string, status: Op["status"], state: string): Op {
  return {
    id, type: "chat_turn", task: "make it blue", contextPack: {} as Op["contextPack"],
    lane: "interactive" as Op["lane"], retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000] },
    ownerId: "u", visibility: "private" as Op["visibility"], status,
    createdAt: "2026-11-29T10:00:00.000Z", attemptCount: 0,
    ...(status === "running" ? {} : { completedAt: "2026-11-29T10:01:00.000Z" }),
    canonical: { state } as Op["canonical"],
  };
}

/** A chat turn as create-op writes it: the chat replayed, the turn's own
 *  message, then a row the run itself added. */
function runWithChatCopy(id: string, status: Op["status"], state: string): void {
  writeOp(mkOp(id, status, state));
  seedOpMessages(id, { cleanHistory: chat, images: [] } as unknown as PreparedAgentRequest, "make it blue");
  appendOpMessage({
    messageId: `am-${id}-0-5-x`, opId: id, turnIdx: 0, seqInTurn: 5,
    role: "assistant", content: { text: "It's blue now." }, createdAt: "2026-11-29T10:00:30.000Z",
  });
}

describe("dropReplayedHistory", () => {
  it("removes a finished run's copy of the chat and keeps the run's own rows as they were", () => {
    runWithChatCopy("op_done", "completed", "succeeded");
    const before = readOpMessages("op_done");
    expect(before.filter((r) => isSeededHistoryRow(r.messageId))).toHaveLength(chat.length);
    const sizeBefore = statSync(opMessagesPath("op_done")).size;

    const freed = dropReplayedHistory("op_done");

    expect(freed).toBe(sizeBefore - statSync(opMessagesPath("op_done")).size);
    expect(freed).toBeGreaterThan(0);
    const after = readOpMessages("op_done");
    expect(after).toEqual(before.filter((r) => !isSeededHistoryRow(r.messageId)));
    expect(after.map((r) => (r.content as { text: string }).text)).toEqual(["make it blue", "It's blue now."]);
    // Nothing left to drop on the next pass.
    expect(dropReplayedHistory("op_done")).toBe(0);
  });

  it("leaves a run that is still running untouched", () => {
    runWithChatCopy("op_running", "running", "running");
    const text = readFileSync(opMessagesPath("op_running"), "utf-8");
    expect(dropReplayedHistory("op_running")).toBe(0);
    expect(readFileSync(opMessagesPath("op_running"), "utf-8")).toBe(text);
  });

  it("keeps a failed or cancelled run's own rows too", () => {
    runWithChatCopy("op_failed", "failed", "failed");
    expect(dropReplayedHistory("op_failed")).toBeGreaterThan(0);
    expect(readOpMessages("op_failed").map((r) => r.messageId.slice(0, 3))).toEqual(["um-", "am-"]);
  });
});

describe("dropFinishedRunsReplayedHistory", () => {
  it("trims every finished run that still holds a copy, and only those", async () => {
    runWithChatCopy("op_batch_done", "completed", "succeeded");
    runWithChatCopy("op_batch_cancelled", "cancelled", "cancelled");
    runWithChatCopy("op_batch_live", "running", "running");

    const first = await dropFinishedRunsReplayedHistory();
    expect(first.trimmed).toBe(2);
    expect(first.failed).toBe(0);
    expect(first.bytes).toBeGreaterThan(0);
    expect(readOpMessages("op_batch_live").some((r) => isSeededHistoryRow(r.messageId))).toBe(true);
    expect(await dropFinishedRunsReplayedHistory()).toEqual({ trimmed: 0, bytes: 0, failed: 0 });
  });
});
