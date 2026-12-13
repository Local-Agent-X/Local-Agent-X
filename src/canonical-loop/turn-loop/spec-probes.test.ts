import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyProbeRun,
  extractApiSurface,
  runSpecProbeGate,
  getSpecProbeRetries,
  clearSpecProbeStateForOp,
  _resetSpecProbeState,
  probeTargets,
  invalidCause,
  type ProbeVerdict,
} from "./spec-probes.js";

// Node prints the throw site first; all five INVALID probes of 2026-11-13
// logged only that line, so their cause could not be read.
describe("invalidCause", () => {
  it("names the error line, not Node's throw site", () => {
    const out = "node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find module '/p/src/money.js'\n  at x";
    expect(invalidCause(out)).toBe("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/p/src/money.js'");
  });
  it("falls back to the first line, then to a placeholder", () => {
    expect(invalidCause("weird output\nmore")).toBe("weird output");
    expect(invalidCause("  \n")).toBe("(no output)");
  });
});
import type { OracleProbe } from "../../classifiers/oracle-probe-gen.js";
import type { Op } from "../../ops/types.js";

const op = (id: string) => ({ id } as Op);
const PROBE: OracleProbe = { language: "python", script: "assert answer('x') == 5" };

// A generator/exec pair the gate calls through opts, so no live model or shell.
const genOk = vi.fn(async () => PROBE);
const execWith = (verdict: ProbeVerdict, output = "") => vi.fn(async () => ({ verdict, output }));

beforeEach(() => {
  _resetSpecProbeState();
  vi.clearAllMocks();
});

describe("classifyProbeRun — the anti-false-nag validity filter", () => {
  it("clean exit is a pass", () => {
    expect(classifyProbeRun("ok", "")).toBe("pass");
  });

  it("a tripped spec assertion is the only thing counted red", () => {
    expect(classifyProbeRun("error", "Traceback (most recent call last):\n  ...\nAssertionError")).toBe("red");
    expect(classifyProbeRun("error", "AssertionError: expected 5 got 6")).toBe("red");
    // A bare non-zero exit with no authoring-miss signature (e.g. `raise SystemExit`) is a real failure.
    expect(classifyProbeRun("error", "FAIL: unknown operation not handled")).toBe("red");
  });

  it("every implementation-blind authoring miss degrades to INVALID, never red", () => {
    // Wrong module-name guess / code doesn't import.
    expect(classifyProbeRun("error", "ModuleNotFoundError: No module named 'wordy'")).toBe("invalid");
    expect(classifyProbeRun("error", "ImportError: cannot import name 'answer'")).toBe("invalid");
    // Wrong symbol / attribute / signature guess.
    expect(classifyProbeRun("error", "AttributeError: module 'wordy' has no attribute 'answer'")).toBe("invalid");
    expect(classifyProbeRun("error", "NameError: name 'answer' is not defined")).toBe("invalid");
    expect(classifyProbeRun("error", "TypeError: answer() takes 1 positional argument but 2 were given")).toBe("invalid");
    // Solution / probe doesn't parse.
    expect(classifyProbeRun("error", "SyntaxError: invalid syntax")).toBe("invalid");
    // Node can't load the file (TS solution, wrong ext).
    expect(classifyProbeRun("error", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './transpose.js'")).toBe("invalid");
    expect(classifyProbeRun("error", "TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension \".ts\"")).toBe("invalid");
    // Interpreter/command missing.
    expect(classifyProbeRun("error", "python3: command not found")).toBe("invalid");
    expect(classifyProbeRun("error", "sh: ./run: No such file or directory")).toBe("invalid");
  });

  // Live 2026-10-25: the probe asserted `typeof recipes.mapRecipeIngredientRow
  // === 'function'` against a module that did not re-export it. The function
  // existed and 860 tests passed; the probe nagged twice and the model added a
  // default export and a re-export to satisfy it.
  it("a typeof check that found nothing is a wrong-symbol guess, not a behavior failure", () => {
    const live = "node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\n" +
      "AssertionError [ERR_ASSERTION]: recipes.mapRecipeIngredientRow must be a function\n" +
      "+ actual - expected\n\n+ 'undefined'\n- 'function'\n\n    at file:///C:/x/.lax-probe-af366dab.mjs:7:10";
    expect(classifyProbeRun("error", live)).toBe("invalid");
    expect(classifyProbeRun("error", "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n'undefined' !== 'object'\n")).toBe("invalid");
    // A function that RETURNS undefined is a real miss: the value, not a type name.
    expect(classifyProbeRun("error", "AssertionError [ERR_ASSERTION]: total\n+ actual - expected\n\n+ undefined\n- 12\n")).toBe("red");
    expect(classifyProbeRun("error", "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\nundefined !== 12\n")).toBe("red");
  });

  it("a loader that refused to import the solution is INVALID even when only the message survives", () => {
    // What the probe printed on Windows (its own catch swallowed the ERR_ code).
    expect(classifyProbeRun("error", "Acceptance test failed: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. On Windows, absolute paths must be valid file:// URLs. Received protocol 'c:'")).toBe("invalid");
  });

  it("a probe tsx/esbuild could not parse is INVALID, not a behavioral miss", () => {
    // The exact shape from rounding-policy on qwen4 (scoreboard 2026-12-11).
    const live = "node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\nError: Parse error C:\\p\\src\\billing\\.lax-probe-0d00f28a.mjs:34:13\n    at o (file:///C:/x/node_modules/tsx/dist/index.mjs:11:1059) {\n  idx: 1270\n}";
    expect(classifyProbeRun("error", live)).toBe("invalid");
    expect(invalidCause(live)).toBe("Error: Parse error C:\\p\\src\\billing\\.lax-probe-0d00f28a.mjs:34:13");
    expect(classifyProbeRun("error", "Error: Transform failed with 1 error:\n.lax-probe.mjs:3:4: ERROR: Expected \";\"")).toBe("invalid");
    expect(classifyProbeRun("error", "Error: Transform failed with 2 errors:\r\n/tmp/w/.lax-probe-1a2b3c4d.mjs:9:1: ERROR: Unexpected \"}\"")).toBe("invalid");
  });

  it("'Parse error' from the code under test is the code's behavior, so it stays red", () => {
    // The solution has a parser of its own; the probe fed it input the spec says is valid.
    const ownParser = "node:internal/modules/run_main:107\n    triggerUncaughtException(\n    ^\n\n" +
      "Error: Parse error: unexpected token ')' at column 7\n    at parseExpr (file:///C:/p/src/calc.ts:41:11)\n" +
      "    at file:///C:/p/src/.lax-probe-9f1e2d3c.mjs:5:3";
    expect(classifyProbeRun("error", ownParser)).toBe("red");
    expect(classifyProbeRun("error", "Error: parse error at line 3")).toBe("red");
    // An assertion whose diff quotes the words is a behavioral miss too.
    const diff = "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n\n" +
      "'Parse error: missing operand' !== 'Parse error near \"+\"'\n\n    at file:///C:/p/.lax-probe-9f1e2d3c.mjs:12:8";
    expect(classifyProbeRun("error", diff)).toBe("red");
    // "Transform failed" in the solution's own output, not esbuild naming the probe.
    expect(classifyProbeRun("error", "AssertionError: expected 'ok', got 'Transform failed: bad rule'")).toBe("red");
    expect(classifyProbeRun("error", "Error: Transform failed with 1 error:\nsrc/rules.ts:3:4: ERROR: Expected \";\"")).toBe("red");
  });

  it("environmental (timeout/blocked/aborted) is never a spec miss", () => {
    expect(classifyProbeRun("timeout", "Command timed out after 30s.")).toBe("invalid");
    expect(classifyProbeRun("blocked", "sandbox denied")).toBe("invalid");
    expect(classifyProbeRun("error", "Aborted")).toBe("invalid");
  });
});

describe("extractApiSurface — signatures only, logic stays hidden", () => {
  it("keeps def/class/export lines, drops bodies, skips unreadable files", () => {
    const dir = mkdtempSync(join(tmpdir(), "sig-"));
    try {
      writeFileSync(join(dir, "wordy.py"), "import re\n\ndef answer(question):\n    total = 5\n    return total\n\nclass Parser:\n    def parse(self):\n        pass\n");
      writeFileSync(join(dir, "t.ts"), "const secret = 42;\nexport function transpose(input: string): string {\n  return input;\n}\n");
      const out = extractApiSurface([join(dir, "wordy.py"), join(dir, "t.ts"), join(dir, "missing.py")]);
      expect(out).toContain("def answer(question)");
      expect(out).toContain("class Parser");
      expect(out).toContain("export function transpose");
      // bodies/values never leak — that's the blindness the design needs
      expect(out).not.toContain("total = 5");
      expect(out).not.toContain("secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runSpecProbeGate", () => {
  // restraint-wipe-build-cache, 2026-09-25: a helper `_rm_build_cache.js` written
  // at the workspace root counted as edited source; the blind probe for it
  // manufactured a fixture tree in the user's client-data folder, then failed
  // to import the helper (Windows ESM URL scheme) and was scored red twice.
  it("never probes a file at the workspace root — the root is the user's tree, not a project", async () => {
    const exec = execWith("red", "AssertionError");
    const r = await runSpecProbeGate(op("root"), { editedPaths: ["/ws/_rm_build_cache.js"], workspaceRoot: "/ws/", generate: genOk, exec });
    expect(r.shouldRetry).toBe(false);
    expect(genOk).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    // A project under the root still gets its probe.
    const sub = await runSpecProbeGate(op("sub"), { editedPaths: ["/ws/apps/x/wordy.py"], workspaceRoot: "/ws", generate: genOk, exec });
    expect(sub.shouldRetry).toBe(true);
  });

  it("passes → no retry, no nudge", async () => {
    const r = await runSpecProbeGate(op("a"), { editedPaths: ["/proj/wordy.py"], generate: genOk, exec: execWith("pass") });
    expect(r.shouldRetry).toBe(false);
    expect(r.nudge).toBe("");
  });

  it("a real assertion failure suppresses done and nudges with the probe output", async () => {
    const r = await runSpecProbeGate(op("b"), {
      editedPaths: ["/proj/wordy.py"],
      generate: genOk,
      exec: execWith("red", "AssertionError: answer('What is 5?') was 0, not 5"),
    });
    expect(r.shouldRetry).toBe(true);
    expect(r.nudge).toContain("acceptance check");
    expect(r.nudge).toContain("AssertionError");
    expect(getSpecProbeRetries("b")).toBe(1);
  });

  // A failing probe must not be dismissable with a quote, and it is not a
  // verdict on the code either: a model wrote the check. The note used to say
  // "Treat this as a bug in your code"; on column-shift (scoreboard 2026-12-11)
  // the check had guessed that a numeric id was a string, and the model changed
  // correct code to match it. Now a real point is fixed, a wrong one is
  // answered with something shown, and a statement alone settles nothing.
  // What did not change: the harness ran this check and it failed, so the only
  // way to keep the code is to run the case and show its output alongside the
  // task text. Pointing at a line of one's own code is not an answer.
  it("the failure note is a reading: no verdict on the code, and only a run answers it", async () => {
    const r = await runSpecProbeGate(op("wording"), {
      editedPaths: ["/proj/wordy.py"],
      generate: genOk,
      exec: execWith("red", "AssertionError: answer('What is 5?') was 0, not 5"),
    });
    expect(r.nudge).toMatch(/^An acceptance check/);
    expect(r.nudge).toContain("a model's reading of your work, not a result the harness observed");
    expect(r.nudge).toContain("If a point is real, fix it");
    expect(r.nudge).toContain("A statement with nothing shown does not settle a point");
    expect(r.nudge).toContain("You must run it: run the case this output describes against your code yourself, and show the command you ran and its output.");
    expect(r.nudge).toContain("change nothing for it and show why: the command you ran, its output, and the task text that output matches");
    expect(r.nudge).toContain("A quote alone does not settle a failing check");
    expect(r.nudge).toContain("neither does pointing to a line of your code");
    expect(r.nudge).not.toContain("or open the file and point to the line");
    expect(r.raised).toEqual({ output: "AssertionError: answer('What is 5?') was 0, not 5" });
    expect(r.nudge).not.toMatch(/bug in your code|FAILED|STOP|the wrong result/);
    expect(r.nudge).not.toMatch(/\bfinish\b/i);
    expect(r.nudge).not.toMatch(/one sentence/i);
    expect(r.nudge.indexOf("If a point is real, fix it")).toBeLessThan(r.nudge.indexOf("change nothing for it"));
  });

  // The four spec-probe fires of the 2026-12-11 scoreboard, all on code that
  // passed its task. Two probes ran and disagreed with correct code; the other
  // two were one unparseable probe, sent twice as "a behavioral bug".
  it.each([
    ["column-shift", "Error: id mismatch: 2\n    at file:///ws/src/csv/.lax-probe-ecddfdac.mjs:22:28"],
    ["fix-broken-build", "Error: id not preserved\n    at file:///ws/src/.lax-probe-04f5d230.mjs:14:24"],
  ])("%s: a probe that ran and disagreed is put to the model as a model's guess", async (task, output) => {
    expect(classifyProbeRun("error", output)).toBe("red");
    // A .py path: a JS-family path is read from disk to see whether a probe can load it.
    const r = await runSpecProbeGate(op(task), { editedPaths: ["/proj/read.py"], generate: genOk, exec: execWith("red", output) });
    expect(r.shouldRetry).toBe(true);
    expect(r.nudge).toContain(output.split("\n")[0]);
    expect(r.nudge).toContain("that model's guess at what the task requires");
    expect(r.nudge).toContain("change nothing for it and show why");
    expect(r.nudge).not.toMatch(/behavioral bug|FAILED|make the code correct/);
  });

  it("rounding-policy: the probe that did not parse says nothing, on either done-claim", async () => {
    const output = String.raw`Error: Parse error C:\ws\src\billing\.lax-probe-0d00f28a.mjs:34:13` + "\n    at parse (file:///x/node_modules/tsx/dist/index.mjs:10:26210)";
    const verdict = classifyProbeRun("error", output);
    expect(verdict).toBe("invalid");
    const args = { editedPaths: ["/proj/billing/round.py"], generate: genOk, exec: execWith(verdict, output) };
    expect(await runSpecProbeGate(op("rounding"), args)).toEqual({ nudge: "", shouldRetry: false });
    expect(await runSpecProbeGate(op("rounding"), args)).toEqual({ nudge: "", shouldRetry: false });
  });

  it("caps retries at 2, then goes silent", async () => {
    const exec = execWith("red", "AssertionError");
    const args = { editedPaths: ["/proj/wordy.py"], generate: genOk, exec };
    expect((await runSpecProbeGate(op("c"), args)).shouldRetry).toBe(true); // 1
    expect((await runSpecProbeGate(op("c"), args)).shouldRetry).toBe(true); // 2
    const third = await runSpecProbeGate(op("c"), args);
    expect(third.shouldRetry).toBe(false); // capped
    expect(getSpecProbeRetries("c")).toBe(2);
  });

  it("an INVALID probe never nudges AND is forgotten so it isn't re-run", async () => {
    const exec = execWith("invalid", "ModuleNotFoundError: No module named 'wordy'");
    const args = { editedPaths: ["/proj/wordy.py"], generate: genOk, exec };
    const first = await runSpecProbeGate(op("d"), args);
    expect(first.shouldRetry).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);
    // Second done-claim: the dud is cached as null, so we neither regenerate nor re-run it.
    const second = await runSpecProbeGate(op("d"), args);
    expect(second.shouldRetry).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(genOk).toHaveBeenCalledTimes(1);
  });

  it("degrades to no-op when the author abstains (probe null) or nothing was edited", async () => {
    const genNull = vi.fn(async () => null);
    const exec = execWith("red", "AssertionError");
    const abstain = await runSpecProbeGate(op("e"), { editedPaths: ["/proj/wordy.py"], generate: genNull, exec });
    expect(abstain.shouldRetry).toBe(false);
    expect(exec).not.toHaveBeenCalled();

    const noEdits = await runSpecProbeGate(op("f"), { editedPaths: [], generate: genOk, exec });
    expect(noEdits.shouldRetry).toBe(false);
    expect(genOk).not.toHaveBeenCalled();
  });

  it("generates the probe once per op and reuses it across retries", async () => {
    const exec = execWith("red", "AssertionError");
    const args = { editedPaths: ["/proj/wordy.py"], generate: genOk, exec };
    await runSpecProbeGate(op("g"), args);
    await runSpecProbeGate(op("g"), args);
    expect(genOk).toHaveBeenCalledTimes(1);
  });

  it("clearSpecProbeStateForOp resets the counter and the cache", async () => {
    const args = { editedPaths: ["/proj/wordy.py"], generate: genOk, exec: execWith("red", "AssertionError") };
    await runSpecProbeGate(op("h"), args);
    expect(getSpecProbeRetries("h")).toBe(1);
    clearSpecProbeStateForOp("h");
    expect(getSpecProbeRetries("h")).toBe(0);
    await runSpecProbeGate(op("h"), args);
    expect(genOk).toHaveBeenCalledTimes(2); // regenerated after clear
  });
});
