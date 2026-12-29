import { mkdtempSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sessionLogStamp } from "./session-message-log.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-stamp-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it("changes when another file of the same size and time takes the chat's place", () => {
  const log = join(dir, "chat.jsonl");
  const next = join(dir, "next.tmp");
  const at = new Date("2026-12-01T00:00:00Z");
  for (const [path, text] of [[log, "aaaa"], [next, "bbbb"]]) { writeFileSync(path, text); utimesSync(path, at, at); }
  const before = sessionLogStamp(dir, "chat");
  const { mtimeMs, size } = statSync(log);
  renameSync(next, log);
  expect(statSync(log)).toMatchObject({ mtimeMs, size });
  expect(sessionLogStamp(dir, "chat")).not.toBe(before);
  expect(sessionLogStamp(dir, "none")).toBeNull();
});
