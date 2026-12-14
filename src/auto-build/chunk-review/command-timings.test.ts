import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DATA = mkdtempSync(join(tmpdir(), "lax-command-timings-"));
vi.mock("../../lax-data-dir.js", () => ({ getLaxDir: () => DATA }));

const { FIRST_LIMIT_MS, LONGEST_LIMIT_MS, commandLimit, noteCommandCutOff, noteCommandFinished } = await import("./command-timings.js");

afterAll(() => rmSync(DATA, { recursive: true, force: true }));

// A suite that takes four minutes used to be cut at 180 s and sent back as a
// hang, a fix round spent on a chunk that broke nothing.
describe("a build command's limit, from what it has done here", () => {
  it("is the first limit for a command never run, with no finish on record", () => {
    expect(commandLimit("/apps/a", "npm test")).toEqual({ limitMs: FIRST_LIMIT_MS, finishedInMs: 0 });
  });

  it("doubles after a cut-off run, up to the longest limit", () => {
    noteCommandCutOff("/apps/b", "npm test", FIRST_LIMIT_MS);
    expect(commandLimit("/apps/b", "npm test")).toEqual({ limitMs: 2 * FIRST_LIMIT_MS, finishedInMs: 0 });
    noteCommandCutOff("/apps/b", "npm test", LONGEST_LIMIT_MS);
    expect(commandLimit("/apps/b", "npm test").limitMs).toBe(LONGEST_LIMIT_MS);
  });

  it("is twice what its last finished run took, which is then on record", () => {
    noteCommandFinished("/apps/c", "npm test", 240_000);
    expect(commandLimit("/apps/c", "npm test")).toEqual({ limitMs: 480_000, finishedInMs: 240_000 });
    // Kept per project and command.
    expect(commandLimit("/apps/c", "npm run build").finishedInMs).toBe(0);
    expect(commandLimit("/apps/d", "npm test").finishedInMs).toBe(0);
  });
});
