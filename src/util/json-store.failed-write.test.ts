// A store that keeps its last good copy, when a save fails over a damaged file.
import { afterAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const disk = vi.hoisted(() => ({ refuses: null as string | null }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      if (to === disk.refuses) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      fs.renameSync(from, to);
    },
  };
});

const { createJsonStore } = await import("./json-store.js");

const dir = mkdtempSync(join(tmpdir(), "json-store-failed-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("loses nothing: what was kept is still read, and is in the next save", () => {
  const file = join(dir, "pins.json");
  const store = createJsonStore(file, { defaults: () => ({ pins: [] as string[] }), keepsLastGood: true });
  const pin = (id: string) => store.mutate((draft) => { draft.pins.push(id); });
  pin("a");
  writeFileSync(file, '{"pins":[');
  disk.refuses = file;
  expect(() => pin("b")).toThrow("no space left");
  disk.refuses = null;
  expect(store.load().pins).toEqual(["a"]);
  pin("c");
  expect(store.load().pins).toEqual(["a", "c"]);
});
