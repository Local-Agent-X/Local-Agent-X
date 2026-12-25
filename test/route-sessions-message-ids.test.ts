// A message's id against the phone's half of the contract (vendor/message-ids.ts): the
// phone matches the messages it sent to the rows of GET /api/sessions/<id> by it, so
// the row must carry it under the names the phone reads, after a save and a reload.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordMessageProvenance } from "../src/memory/session-message-provenance.js";
import { SessionStore } from "../src/memory/session-store.js";
import type { ServerContext } from "../src/server-context.js";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import type { Session } from "../src/types.js";
import { messageIdsOf, parseSentMessageIds, type ChatSendFrame } from "../src/broker-transport/vendor/protocol.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-message-ids-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The chat as the phone reads it, from a store that only has the saved file. */
async function history(query = ""): Promise<Array<Record<string, unknown>>> {
  const sessionStore = new SessionStore(dir);
  const ctx = { sessionStore, flushSession: async () => {}, getOrCreateSession: (id: string) => sessionStore.load(id)! } as unknown as ServerContext;
  const cap = mockResponse();
  await handleSessionRoutes("GET", new URL(`http://test/api/sessions/mobile-1${query}`), mockJsonRequest({}), cap.res, ctx, "operator");
  return (JSON.parse(cap.body) as { messages: Array<Record<string, unknown>> }).messages;
}

function save(rows: Array<[content: string, ids?: Parameters<typeof recordMessageProvenance>[1]["sentIds"]]>): void {
  const messages = rows.map(([content, sentIds]) => {
    const message = { role: "user" as const, content };
    recordMessageProvenance(message, { sentIds });
    return message;
  });
  new SessionStore(dir).save({ id: "mobile-1", title: "t", createdAt: 1, updatedAt: 1, messages } as Session);
}

describe("message ids on a chat's history", () => {
  it("a repeated 'continue' comes back as two rows, each under its own id", async () => {
    save([["continue", { clientMessageId: "cid-1" }], ["continue", { clientMessageId: "cid-2" }], ["and blue", { injectId: "inj-3" }], ["wait", { clientMessageId: "cid-4", injectId: "cid-4" }]]);
    const rows = await history();
    expect(rows.map((r) => r.content)).toEqual(["continue", "continue", "and blue", "wait"]);
    expect(rows.map(parseSentMessageIds)).toEqual([
      { clientMessageId: "cid-1" }, { clientMessageId: "cid-2" }, { injectId: "inj-3" }, { clientMessageId: "cid-4", injectId: "cid-4" },
    ]);
  });

  it("messages joined into one come back as one row that names them all, in order", async () => {
    save([["one\n\ntwo", { joinedMessageIds: ["cid-1", "inj-2"] }]]);
    const [row] = await history();
    expect(row).toMatchObject({ role: "user", content: "one\n\ntwo", joinedMessageIds: ["cid-1", "inj-2"] });
    expect(row).not.toHaveProperty("clientMessageId");
    expect(row).not.toHaveProperty("injectId");
    expect(messageIdsOf(row)).toEqual(["cid-1", "inj-2"]);
    expect(await history("?view=raw")).toEqual([{ role: "user", content: "one\n\ntwo" }]);
  });

  it("a message sent without an id (an older phone, the desktop's own) has neither field", async () => {
    save([["hello"], ["again", {}]]);
    for (const row of await history()) {
      expect(row).not.toHaveProperty("clientMessageId");
      expect(row).not.toHaveProperty("injectId");
    }
    expect(readFileSync(join(dir, "sessions", "mobile-1.jsonl"), "utf8")).not.toContain("sentIds");
  });

  it("the stored message itself, which providers are sent, never holds an id", async () => {
    save([["continue", { clientMessageId: "cid-1" }]]);
    expect(await history("?view=raw")).toEqual([{ role: "user", content: "continue" }]);
  });

  it("the phone's frame names the id as the desktop reads it", () => {
    const frame: ChatSendFrame = { type: "chat", sessionId: "mobile-1", message: "hi", attachments: [], clientMessageId: "cid-1" };
    expect(parseSentMessageIds(frame)).toEqual({ clientMessageId: "cid-1" });
  });
});
