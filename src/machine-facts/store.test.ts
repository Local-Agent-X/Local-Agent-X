import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exampleOf, readMachineFacts, withRefusal, writeMachineFacts } from "./store.js";
import { _resetMachineFactsCache, machineFactsText, recordMachineRefusal } from "./index.js";

const BLOCK = "Windows Application Control blocked a file the command loads";
const dirs: string[] = [];
function tempPath(): string {
  const d = mkdtempSync(join(tmpdir(), "machine-facts-"));
  dirs.push(d);
  return join(d, "machine-facts.json");
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  _resetMachineFactsCache();
});

describe("machine facts store", () => {
  it("reads nothing known from a missing or broken file", () => {
    const p = tempPath();
    expect(readMachineFacts(p)).toEqual({ seen: [] });
    writeFileSync(p, "{ not json");
    expect(readMachineFacts(p)).toEqual({ seen: [] });
  });

  it("round-trips what it wrote", () => {
    const p = tempPath();
    const facts = withRefusal({ seen: [] }, { what: BLOCK, command: "npm run check" }, new Date("2026-11-25T00:00:00Z"));
    writeMachineFacts(facts, p);
    expect(readMachineFacts(p)).toEqual(facts);
  });

  it("counts a repeated refusal once, keeping its first sighting and latest example", () => {
    let f = withRefusal({ seen: [] }, { what: BLOCK, command: "npm run check" }, new Date("2026-11-25T00:00:00Z"));
    f = withRefusal(f, { what: BLOCK, advice: "Use a signed runtime.", command: "probe-test.exe" }, new Date("2026-12-06T00:00:00Z"));
    expect(f.seen).toEqual([{
      what: BLOCK, advice: "Use a signed runtime.", count: 2,
      firstSeen: "2026-11-25T00:00:00.000Z", lastSeen: "2026-12-06T00:00:00.000Z", example: "probe-test.exe",
    }]);
  });

  it("keeps at most 20 kinds, most recent first", () => {
    let f = { seen: [] as ReturnType<typeof withRefusal>["seen"] };
    for (let i = 0; i < 25; i++) f = withRefusal(f, { what: `kind ${i}`, command: "x" }, new Date(Date.UTC(2026, 0, 1 + i)));
    expect(f.seen).toHaveLength(20);
    expect(f.seen[0].what).toBe("kind 24");
  });

  it("writes an example with the home folder as ~ and on one short line", () => {
    expect(exampleOf("C:\\Users\\someone\\proj\\probe.exe\n  --flag", "C:\\Users\\someone")).toBe("~\\proj\\probe.exe --flag");
    expect(exampleOf("x".repeat(300), "/home/a")).toHaveLength(120);
  });

  // The class this module exists for: what one build met reaches the next.
  it("a recorded refusal shows in the text every later prompt reads", () => {
    recordMachineRefusal({ what: BLOCK, advice: "Use a signed runtime.", command: "npm run check" });
    _resetMachineFactsCache();
    expect(machineFactsText()).toContain(`${BLOCK}: 1 time`);
  });
});
