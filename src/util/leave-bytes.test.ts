import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { leaveBytesAt } from "./leave-bytes.js";

let dir = "", path = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-leave-")); path = join(dir, "copy.bin"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const BYTES = Buffer.from([1, 0, 255, 200]);

describe("leaveBytesAt", () => {
  it("writes them, byte for byte, and leaves nothing else behind", () => {
    leaveBytesAt(path, BYTES);
    expect(readFileSync(path)).toEqual(BYTES);
    expect(readdirSync(dir)).toEqual(["copy.bin"]);
  });
  it("replaces another file of that name, one of the same length too", () => {
    for (const other of [Buffer.from("other"), Buffer.alloc(BYTES.length), Buffer.alloc(0)]) {
      writeFileSync(path, other);
      leaveBytesAt(path, BYTES);
      expect(readFileSync(path)).toEqual(BYTES);
    }
  });
  it("leaves a file that already is these bytes as it is", () => {
    writeFileSync(path, BYTES);
    utimesSync(path, new Date(1000), new Date(1000));
    leaveBytesAt(path, BYTES);
    expect(statSync(path).mtimeMs).toBe(1000);
  });
  it("is a file of its own: a second name of a file elsewhere is replaced, that file kept", () => {
    for (const held of [Buffer.from("elsewhere"), BYTES]) {
      const other = join(dir, "other.bin");
      writeFileSync(other, held);
      rmSync(path, { force: true });
      linkSync(other, path);
      leaveBytesAt(path, BYTES);
      expect([statSync(path).nlink, readFileSync(path), readFileSync(other)]).toEqual([1, BYTES, held]);
    }
  });
  it("says so when a folder has the name", () => {
    mkdirSync(path);
    expect(() => leaveBytesAt(path, BYTES)).toThrow();
    expect(readdirSync(dir)).toEqual(["copy.bin"]);
  });
});
