/** A turn's note is dropped only when its chat is on disk (ops/unsaved-turns.ts). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Session } from "../types.js";
import { onceChatWritten } from "./chat-writes.js";
import { SessionStore } from "./session-store.js";

const session = (id: string) => ({ id, title: "Dinner", messages: [{ role: "user", content: "book the table" }], createdAt: 1, updatedAt: 1 }) as Session;

it("waits, after a write that failed, for the next one of that chat that lands", () => {
  const dir = mkdtempSync(join(tmpdir(), "lax-chat-writes-"));
  const store = new SessionStore(dir);
  const settled = vi.fn();
  store.save(session("chat-a"));
  onceChatWritten("chat-a", settled);
  expect(settled).toHaveBeenCalledTimes(1);

  // A file where the chats' folder should be: nothing can be written.
  rmSync(join(dir, "sessions"), { recursive: true, force: true });
  writeFileSync(join(dir, "sessions"), "");
  expect(() => store.save(session("chat-a"))).toThrow();
  onceChatWritten("chat-a", settled);
  expect(settled).toHaveBeenCalledTimes(1);

  rmSync(join(dir, "sessions"));
  mkdirSync(join(dir, "sessions"));
  store.save(session("chat-b"));
  expect(settled).toHaveBeenCalledTimes(1);
  store.save(session("chat-a"));
  expect(settled).toHaveBeenCalledTimes(2);
});
