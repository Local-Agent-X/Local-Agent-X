// Two places a check can fail around a command that has a credential file in it.
// Neither may let its output through unjudged.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolResult } from "../types.js";

const broken = vi.hoisted(() => ({ reading: false }));
vi.mock("./dotenv-view.js", async (original) => {
  const real = await original<typeof import("./dotenv-view.js")>();
  return { ...real, fileText: (path: string) => { if (broken.reading) throw new Error("broken"); return real.fileText(path); } };
});
const { applyResultTaintPolicy, setPreExecuteTaintFloor } = await import("./sensitive-read-taint.js");

const VALUE = "q7RzLm2Vx9Tb4Kd8Ws3N";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "mask-failure-")); writeFileSync(join(dir, ".env"), `TOTP_SEED=${VALUE}\n`); });
afterEach(() => { broken.reading = false; rmSync(dir, { recursive: true, force: true }); });
const args = () => ({ command: "cat .env", _cwd: dir });

it("the files cannot be judged before the command: what it prints is withheld", () => {
  broken.reading = true;
  const floor = setPreExecuteTaintFloor("bash", args(), "s1");
  broken.reading = false;
  const out = applyResultTaintPolicy("bash", args(), "s1", { content: `the value ${VALUE}`, isError: false } as ToolResult, floor)!;
  expect(JSON.stringify(out)).not.toContain(VALUE);
  expect(out.metadata?.redacted).toBe(true);
});

it("the output cannot be masked after it: it is withheld", () => {
  const floor = setPreExecuteTaintFloor("bash", args(), "s2");
  writeFileSync(join(dir, ".env"), `TOTP_SEED=${VALUE}\nPORT=1\n`); // changed by the command, so it is read again
  broken.reading = true;
  const out = applyResultTaintPolicy("bash", args(), "s2", { content: `the value ${VALUE}`, isError: false } as ToolResult, floor)!;
  expect(JSON.stringify(out)).not.toContain(VALUE);
  expect(String(out.content)).toContain("could not read");
});
