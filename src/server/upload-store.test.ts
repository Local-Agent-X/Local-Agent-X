import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { storeUpload } from "./upload-store.js";

const dir = mkdtempSync(join(tmpdir(), "lax-upload-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stored = (data: Buffer): string => {
  const put = storeUpload(dir, "note.txt", data);
  if (!put.ok) throw new Error(put.error);
  return put.file.url.slice("/uploads/".length);
};

it("stores the bytes that came, whatever already has their name", () => {
  const data = Buffer.from("the user's own words");
  const first = stored(data);
  writeFileSync(join(dir, first), "somebody else's");
  expect(stored(data)).toBe(first);
  expect(readFileSync(join(dir, first))).toEqual(data);
});
