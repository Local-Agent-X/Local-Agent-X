import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyAllSessions, planAllSessions } from "./session-time-backfill.js";
import type { OpMessageRow } from "../canonical-loop/public/op-facts.js";
import { readSessionLog, writeSessionLog } from "./session-message-log.js";

// Before 2026-10-07 every save re-stamped every message with the save time.
// The op records kept the truth: each chat turn's user message and when the
// turn started and finished. These pin the repair that writes it back.
describe("session time backfill", () => {
  let lax: string;
  afterEach(() => rmSync(lax, { recursive: true, force: true }));

  const RESAVED = "2026-10-07T17:28:35.570Z";
  const meta = JSON.stringify({ kind: "meta", id: "chat-a", title: "a", createdAt: Date.UTC(2026, 9, 5), updatedAt: 0 });
  const row = (message: object) => JSON.stringify({ kind: "msg", message, createdAt: RESAVED });
  function setup() {
    lax = mkdtempSync(join(tmpdir(), "lax-backfill-"));
    mkdirSync(join(lax, "sessions"));
    const log = [
      meta,
      row({ role: "user", content: "Things have gotten rather interesting" }),
      row({ role: "assistant", content: "What's been going on?" }),
      row({ role: "user", content: "a voice turn with no op" }),
      row({ role: "assistant", content: "reply to it" }),
      row({ role: "user", content: "We have another long car ride today" }),
      row({ role: "user", content: "[nudge]", _harness: "nudge" }),
      row({ role: "assistant", content: "the 2011 story?" }),
      JSON.stringify({ kind: "checkpoint", summary: "s", coversThrough: 1, createdAt: RESAVED }),
    ].join("\n") + "\n";
    writeFileSync(join(lax, "sessions", "chat-a.jsonl"), log);
    const op = (id: string, task: string, createdAt: string, completedAt: string) => {
      mkdirSync(join(lax, "operations", id), { recursive: true });
      writeFileSync(join(lax, "operations", id, "operation.json"), JSON.stringify({ sessionId: "chat-a", task, createdAt, completedAt }));
    };
    op("op_chat_turn_1", "Things have gotten rather interesting", "2026-10-05T03:28:12.000Z", "2026-10-05T03:28:19.000Z");
    op("op_chat_turn_2", "We have another long car ride today", "2026-10-07T15:28:16.000Z", "2026-10-07T15:28:30.000Z");
    return log;
  }

  it("keeps the ids a message was sent under", () => {
    const path = () => join(lax, "sessions", "chat-a.jsonl");
    const log = setup();
    const lines = log.split("\n");
    lines[1] = JSON.stringify({ ...JSON.parse(lines[1]), sentIds: { clientMessageId: "cid-1" } });
    writeFileSync(path(), lines.join("\n"));
    applyAllSessions(lax, planAllSessions(lax), "test");
    const rows = readFileSync(path(), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(rows[1]).toMatchObject({ createdAt: "2026-10-05T03:28:12.000Z", sentIds: { clientMessageId: "cid-1" } });
    expect(rows[2]).not.toHaveProperty("sentIds");
  });

  it("dates each matched turn by its op, keeps a harness nudge inside its turn, marks an unmatched turn unknown", () => {
    setup();
    const [plan] = planAllSessions(lax);
    expect(plan).toMatchObject({ sessionId: "chat-a", turns: 3, matched: 2, unknown: 1 });
    expect(plan.times.map((t) => t.createdAt)).toEqual([
      "2026-10-05T03:28:12.000Z", "2026-10-05T03:28:19.000Z",
      null, null,
      "2026-10-07T15:28:16.000Z", "2026-10-07T15:28:30.000Z", "2026-10-07T15:28:30.000Z",
    ]);
  });

  it("apply backs up first, rewrites only msg rows, and the marker survives the next save", () => {
    const original = setup();
    const backup = applyAllSessions(lax, planAllSessions(lax), "t");
    expect(readFileSync(join(backup, "chat-a.jsonl"), "utf8")).toBe(original);
    const rows = readFileSync(join(lax, "sessions", "chat-a.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(rows[0]).toEqual(JSON.parse(meta));
    expect(rows[8].kind).toBe("checkpoint");
    expect(rows[3]).toMatchObject({ createdAt: RESAVED, timeUnknown: true });
    expect(rows[5].createdAt).toBe("2026-10-07T15:28:16.000Z");

    // A later save by the app keeps both the recovered times and the marker.
    const session = readSessionLog(join(lax, "sessions"), "chat-a")!;
    writeSessionLog(join(lax, "sessions"), session);
    const after = readFileSync(join(lax, "sessions", "chat-a.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "msg");
    expect(after[0].createdAt).toBe("2026-10-05T03:28:12.000Z");
    expect(after[2]).toMatchObject({ timeUnknown: true });
    expect(after[3]).toMatchObject({ timeUnknown: true });
    expect(after[4].createdAt).toBe("2026-10-07T15:28:16.000Z");
  });

  it("re-running the plan after apply changes nothing (idempotent)", () => {
    setup();
    applyAllSessions(lax, planAllSessions(lax), "t1");
    const once = readFileSync(join(lax, "sessions", "chat-a.jsonl"), "utf8");
    applyAllSessions(lax, planAllSessions(lax), "t2");
    expect(readFileSync(join(lax, "sessions", "chat-a.jsonl"), "utf8")).toBe(once);
    expect(existsSync(join(lax, "backups", "session-times-t2"))).toBe(true);
  });

  it("gives each row the op store's messageId where the turn's op has a row of that role, mints the rest, and keeps ids on re-run", () => {
    setup();
    const opRow = (messageId: string, role: OpMessageRow["role"]): OpMessageRow =>
      ({ messageId, opId: "", turnIdx: 0, seqInTurn: 0, role, content: {}, createdAt: "" });
    const rowsOf: Record<string, OpMessageRow[]> = {
      op_chat_turn_1: [opRow("hist-x", "user"), opRow("um-op_chat_turn_1-init-a", "user"), opRow("am-1", "assistant")],
      op_chat_turn_2: [opRow("um-op_chat_turn_2-init-b", "user")],
    };
    const reader = (opId: string) => rowsOf[opId] ?? [];
    const [plan] = planAllSessions(lax, reader);
    expect(plan.times.map((t) => t.id)).toEqual(["um-op_chat_turn_1-init-a", "am-1", null, null, "um-op_chat_turn_2-init-b", null, null]);
    applyAllSessions(lax, plan ? [plan] : [], "i1");
    const ids = () => readFileSync(join(lax, "sessions", "chat-a.jsonl"), "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l)).filter((r) => r.kind === "msg").map((r) => r.id as string);
    const once = ids();
    expect(once.slice(0, 2)).toEqual(["um-op_chat_turn_1-init-a", "am-1"]);
    expect(once[2]).toMatch(/^sm-/);
    applyAllSessions(lax, planAllSessions(lax, reader), "i2");
    expect(ids()).toEqual(once);
  });
});
