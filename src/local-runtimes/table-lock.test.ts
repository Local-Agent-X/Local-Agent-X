import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ranges = vi.hoisted(() => ({ fileReadTensorRanges: vi.fn() }));
vi.mock("./gguf-tensors.js", () => ranges);
const fsMock = vi.hoisted(() => ({ existsSync: vi.fn(() => true) }));
vi.mock("node:fs", async (orig) => ({ ...(await orig<typeof import("node:fs")>()), ...fsMock }));

import { planTableLock, RAM_LEFT_AFTER_LOCK, tableLockEnabled } from "./table-lock.js";

const GB = 2 ** 30;
const BLOB = "C:/models/blobs/sha256-abc";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ modelfile: `# comment\nFROM ${BLOB}\nFROM C:/models/blobs/sha256-projector\nPARAMETER x 1` }))));
  ranges.fileReadTensorRanges.mockImplementation((file: string) =>
    file === BLOB ? [{ name: "per_layer_token_embd.weight", start: 430_575_904, bytes: 13.4 * GB }] : []);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("planTableLock", () => {
  it("locks the table of each model file that has one", async () => {
    const r = await planTableLock("http://127.0.0.1:11434", "qwen4:35b", 64 * GB);
    expect(r).toEqual({ plan: [{ file: BLOB, ranges: [{ name: "per_layer_token_embd.weight", start: 430_575_904, bytes: 13.4 * GB }] }] });
  });

  it("never locks for a runtime on another machine (its files are not here)", async () => {
    expect(await planTableLock("http://192.168.1.20:11434", "qwen4:35b", 64 * GB)).toEqual({ skip: "the runtime is on another machine" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("skips a model with no table read from its file", async () => {
    ranges.fileReadTensorRanges.mockReturnValue([]);
    expect(await planTableLock("http://localhost:11434", "qwen3.8:27b", 64 * GB)).toEqual({ skip: "no table read from the file" });
  });

  it("skips a model file that is not on this machine", async () => {
    fsMock.existsSync.mockReturnValue(false);
    expect(await planTableLock("http://localhost:11434", "qwen4:35b", 64 * GB)).toEqual({ skip: "no table read from the file" });
    fsMock.existsSync.mockReturnValue(true);
  });

  it("skips when the lock would leave the machine short of RAM", async () => {
    const r = await planTableLock("http://localhost:11434", "qwen4:35b", 13.4 * GB + RAM_LEFT_AFTER_LOCK - GB);
    expect("skip" in r && r.skip).toMatch(/would leave under 16\.0 GB/);
  });
});

describe("tableLockEnabled", () => {
  it("is off unless LAX_LOCK_MODEL_TABLES=1", () => {
    expect(tableLockEnabled({})).toBe(false);
    expect(tableLockEnabled({ LAX_LOCK_MODEL_TABLES: "0" })).toBe(false);
    expect(tableLockEnabled({ LAX_LOCK_MODEL_TABLES: "1" })).toBe(true);
  });
});
