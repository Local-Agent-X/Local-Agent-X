// Chat history another agent app wrote is read by that app's real schema, not
// by the column-name guessing a database of unknown origin gets: the guess
// would import a Hermes database's tool rows as things the user said and its
// search tables as a second copy of every message.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { detectFormat, parseExportFile } from "./parsers.js";
import { parseSQLiteFile } from "./parsers-sqlite.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "lax-parsers-agents-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function makeDb(name: string, build: (db: { exec: (sql: string) => void; prepare: (sql: string) => { run: (...args: unknown[]) => void } }) => void): string {
  const path = join(dir, name);
  const db = new Database(path);
  build(db);
  db.close();
  return path;
}

const line = (o: unknown) => JSON.stringify(o);

describe("OpenClaw transcript files", () => {
  const transcript = [
    line({ type: "session", version: 4, id: "sess-1", timestamp: "2026-03-01T10:00:00.000Z", cwd: "/home/u" }),
    line({ type: "model_change", id: "a", parentId: null, timestamp: "2026-03-01T10:00:00.000Z", provider: "x", modelId: "y" }),
    line({ type: "message", id: "b", parentId: "a", timestamp: "2026-03-01T10:00:01.000Z", message: { role: "user", content: "Plan my trip to Lisbon", timestamp: 1772359201000 } }),
    line({ type: "message", id: "c", parentId: "b", timestamp: "2026-03-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "Here is a three-day plan." }, { type: "toolCall", id: "t1", name: "web", arguments: {} }] } }),
    line({ type: "message", id: "d", parentId: "c", timestamp: "2026-03-01T10:00:03.000Z", message: { role: "toolResult", toolCallId: "t1", toolName: "web", content: [{ type: "text", text: "raw page dump" }] } }),
    line({ type: "compaction", id: "e", parentId: "d", timestamp: "2026-03-01T10:00:04.000Z", summary: "summary text" }),
    "{ torn last li",
  ].join("\n");

  it("is recognized by its header line", () => {
    expect(detectFormat(transcript, ".jsonl")).toBe("openclaw");
  });

  it("keeps what the user and the agent said, and drops reasoning, tool traffic and bookkeeping", () => {
    const [convo] = parseExportFile(transcript, ".jsonl");
    expect(convo).toMatchObject({ id: "openclaw-sess-1", source: "openclaw", title: "Plan my trip to Lisbon", createTime: 1772359201000 });
    expect(convo.messages).toEqual([
      { role: "user", content: "Plan my trip to Lisbon", timestamp: 1772359201000 },
      { role: "assistant", content: "Here is a three-day plan.", timestamp: Date.parse("2026-03-01T10:00:02.000Z") },
    ]);
  });

  it("a transcript with no exchange in it is not a conversation", () => {
    expect(parseExportFile(line({ type: "session", id: "empty", timestamp: "2026-03-01T10:00:00.000Z" }), ".jsonl")).toEqual([]);
  });

  it("other JSONL formats are still told apart", () => {
    expect(detectFormat(line({ type: "session_meta" }) + "\n" + line({ type: "event_msg" }), ".jsonl")).toBe("codex-cli");
    expect(detectFormat(line({ type: "user", message: { content: "hi" } }), ".jsonl")).toBe("claude-code");
  });
});

describe("a Hermes Agent session database", () => {
  it("yields one conversation per session, without tool rows or the search tables", () => {
    const path = makeDb("state.db", (db) => {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at REAL NOT NULL, title TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_calls TEXT, timestamp REAL NOT NULL);
        CREATE TABLE messages_fts_content (id INTEGER PRIMARY KEY, content TEXT);
      `);
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("s1", "cli", 1769900000.5, "Tax questions");
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("s2", "desktop", 1769990000, null);
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("s3", "cli", 1769999000, null);
      const add = db.prepare("INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?)");
      add.run("s1", "user", "When is the filing deadline?", null, 1769900001);
      add.run("s1", "assistant", "", '[{"name":"search"}]', 1769900002);
      add.run("s1", "tool", "raw search output", null, 1769900003);
      add.run("s1", "assistant", "April 15.", null, 1769900004);
      add.run("s2", "user", JSON.stringify([{ type: "text", text: "What is in this picture?" }, { type: "image_url", image_url: { url: "data:..." } }]), null, 1769990001);
      add.run("s2", "assistant", "A lighthouse.", null, 1769990002);
      add.run("s3", "user", "hello", null, 1769999001);
      db.prepare("INSERT INTO messages_fts_content VALUES (?, ?)").run(1, "When is the filing deadline?");
    });

    const convos = parseSQLiteFile(path);
    expect(convos.map((c) => [c.id, c.title, c.source, c.messages.length])).toEqual([
      ["hermes-s1", "Tax questions", "hermes", 2],
      ["hermes-s2", "What is in this picture?", "hermes", 2],
    ]);
    expect(convos[0].messages.map((m) => m.content)).toEqual(["When is the filing deadline?", "April 15."]);
    expect(convos[0].createTime).toBe(1769900000500);
    expect(convos[1].messages[0].content).toBe("What is in this picture?");
  });

  it("an older database without a title column still imports", () => {
    const path = makeDb("old-state.db", (db) => {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at REAL NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL);
      `);
      db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("s1", "cli", 1769900000);
      db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)").run("s1", "user", "Remind me about the dentist", 1769900001);
      db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)").run("s1", "assistant", "Noted.", 1769900002);
    });
    expect(parseSQLiteFile(path).map((c) => c.title)).toEqual(["Remind me about the dentist"]);
  });
});

describe("an OpenClaw agent database", () => {
  it("reads plain and compressed transcript events, titled by the session's own name", () => {
    const zstd = (zlib as { zstdCompressSync?: (data: Buffer) => Buffer }).zstdCompressSync;
    const said = (role: string, text: string) => line({ type: "message", id: text, parentId: null, timestamp: "2026-04-02T08:00:00.000Z", message: { role, content: [{ type: "text", text }] } });
    const path = makeDb("openclaw-agent.sqlite", (db) => {
      db.exec(`
        CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, current_session_id TEXT, label TEXT, display_name TEXT);
        CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB, message_role TEXT, PRIMARY KEY (session_id, seq));
      `);
      db.prepare("INSERT INTO session_nodes VALUES (?, ?, ?, ?)").run("agent:main:main", "s9", null, "Garden planning");
      const add = db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)");
      add.run("s9", 2, said("assistant", "Tomatoes after the last frost."), null, "assistant");
      add.run("s9", 1, said("user", "When do I plant tomatoes?"), null, "user");
      if (zstd) add.run("s9", 3, null, zstd(Buffer.from(said("user", "And peppers?"))), "user");
    });

    const [convo] = parseSQLiteFile(path);
    expect(convo).toMatchObject({ id: "openclaw-s9", title: "Garden planning", source: "openclaw" });
    expect(convo.messages.map((m) => m.content)).toEqual([
      "When do I plant tomatoes?", "Tomatoes after the last frost.", ...(zstd ? ["And peppers?"] : []),
    ]);
  });
});

describe("a database from neither app", () => {
  it("still goes through the column-name reading", () => {
    const path = makeDb("other.db", (db) => {
      db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, role TEXT, content TEXT, conversation_id TEXT)");
      db.prepare("INSERT INTO messages (role, content, conversation_id) VALUES (?, ?, ?)").run("user", "hi there", "c1");
      db.prepare("INSERT INTO messages (role, content, conversation_id) VALUES (?, ?, ?)").run("assistant", "hello", "c1");
    });
    expect(parseSQLiteFile(path).map((c) => c.source)).toEqual(["sqlite-messages"]);
  });
});
