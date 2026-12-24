/**
 * The build advisor and the chunk judgment read the same project constitution
 * and give up on a silent model the same way, each under its own message.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consultAdvisor, type AdvisorSituation } from "../src/auto-build/advisor/index.js";
import { createLlmJudgmentHook, type LlmCall } from "../src/auto-build/chunk-review/judgment-hook.js";
import { chunkReportOf } from "../src/auto-build/chunk-review/chunk-report.js";
import type { ParsedChunk } from "../src/auto-build/plan-parser.js";

const chunk: ParsedChunk = {
  number: 1, title: "Booking page", phase: "Phase A", klass: "leaf", slice: "booking route",
  dependsOn: [], scenarios: "1", doneWhen: "page renders", rawSection: "",
};

const report = chunkReportOf(
  { status: "done", doneWhen: "met", note: "ok", specGaps: "", launchReadiness: [], machineBlocked: [], ownerQuestion: "" },
  ["ok.ts"],
);

const advise = (situation: (projectDir: string) => AdvisorSituation) =>
  (projectDir: string, llmCall: LlmCall): Promise<unknown> => consultAdvisor(situation(projectDir), { llmCall });

const ADVISOR_TIMEOUT = { timeoutMs: 18_000, message: "advisor timeout" };

const callers = [
  {
    name: "advisor, phase gate", ...ADVISOR_TIMEOUT,
    run: advise((projectDir) => ({ kind: "phase-gate-scenario-failure", chunk, failedReports: [], passedReports: [], projectDir, attemptNumber: 1 })),
  },
  {
    name: "advisor, push-back", ...ADVISOR_TIMEOUT,
    run: advise((projectDir) => ({ kind: "chunk-review-push-back", chunk, reviewReason: "r", workerReport: "w", projectDir })),
  },
  {
    name: "advisor, systemic halt", ...ADVISOR_TIMEOUT,
    run: advise((projectDir) => ({ kind: "systemic-halt-pattern", gate: "g", recentHalts: [], projectDir })),
  },
  {
    name: "chunk judgment", timeoutMs: 12_000, message: "classifier timeout",
    run: (projectDir: string, llmCall: LlmCall): Promise<unknown> => createLlmJudgmentHook(llmCall)({ chunk, report, projectDir }),
  },
];

/** Where a constitution may live, first match wins. */
const PATHS = ["spec/constitution.md", "spec/CONSTITUTION.md", "CONSTITUTION.md"];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "auto-build-constitution-"));
  mkdirSync(join(dir, "spec"));
  writeFileSync(join(dir, "ok.ts"), "export const ok = 1;");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe.each(callers)("$name", ({ run, timeoutMs, message }) => {
  async function promptSent(): Promise<string> {
    let sent = "";
    await run(dir, async (prompt) => { sent = prompt; return ""; });
    expect(sent).not.toBe("");
    return sent;
  }

  it.each(PATHS)("reads the constitution at %s", async (rel) => {
    writeFileSync(join(dir, rel), `rule kept in ${rel}`);
    expect(await promptSent()).toContain(`rule kept in ${rel}`);
  });

  it("takes the earliest path when several exist", async () => {
    // Written last to first: where file names ignore case the two spec/ names
    // are one file, and it then holds the first path's text.
    for (const rel of [...PATHS].reverse()) {
      writeFileSync(join(dir, rel), `rule kept in ${rel}`);
      const prompt = await promptSent();
      expect(prompt.match(/rule kept in \S+/g)).toEqual([`rule kept in ${rel}`]);
    }
  });

  it("cuts the constitution at 6000 characters", async () => {
    writeFileSync(join(dir, PATHS[0]), "#".repeat(5999) + "Z" + "PAST THE CUT");
    const prompt = await promptSent();
    expect(prompt).toContain("#".repeat(5999) + "Z");
    expect(prompt).not.toContain("ZP");
  });

  it("says there is none when no path has one", async () => {
    expect(await promptSent()).toContain("(no constitution file");
  });

  it("gives up on a silent model at its own limit, with its own message", async () => {
    vi.useFakeTimers();
    // Each caller turns the timeout into null, so the message is seen where the
    // error is made.
    const made: unknown[] = [];
    const RealError = Error;
    vi.stubGlobal("Error", class extends RealError {
      constructor(text?: string) { super(text); made.push(text); }
    });

    let result: unknown = "pending";
    void run(dir, () => new Promise<string>(() => {})).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    const before = { result, made: [...made] };
    await vi.advanceTimersByTimeAsync(1);
    vi.unstubAllGlobals();

    expect(before).toEqual({ result: "pending", made: [] });
    expect(result).toBeNull();
    expect(made).toEqual([message]);
  });
});
