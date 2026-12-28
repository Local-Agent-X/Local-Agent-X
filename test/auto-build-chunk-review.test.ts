import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
/**
 * The chunk review's own checks.
 *
 * What the worker's typed report can decide (only that it stopped, by its own
 * typed word), what it cannot (anything about how a note is worded), the spec
 * diff and phase gates, and the build check that runs after them and outranks
 * whatever the report says.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";

// The build-exec gate's npm scripts go through the caged-spawn seam. The
// sandbox facade is modelled so the wrap is observable and no test reaches a
// real cage; a real node child stands in for each script.
const seam = vi.hoisted(() => ({
  proofPending: false,
  wrapped: [] as Array<{ file: string; args: string[]; env: Record<string, string> }>,
  runInstead: { cmd: "", args: [] as string[] },
}));
vi.mock("../src/sandbox/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sandbox/index.js")>();
  return {
    ...actual,
    awaitSandboxProof: async () => {},
    getSandboxMode: () => "host",
    wrapSpawnForSandbox: (file: string, args: string[], env: Record<string, string>) => {
      if (seam.proofPending) throw new actual.SandboxProofPendingError();
      seam.wrapped.push({ file, args, env });
      return seam.runInstead;
    },
  };
});
// The one model call the mechanical review makes: whether an edited spec is weaker.
const askModel = vi.hoisted(() => vi.fn());
vi.mock("../src/classifiers/classify-with-llm.js", () => ({
  classifyWithLLM: async (asked: { parse: (raw: string) => unknown }) => {
    const raw = await askModel(asked);
    return raw === null ? null : asked.parse(raw);
  },
}));
vi.mock("../src/tools/shell-proxy-env.js", () => ({ shellProxyEnv: async () => ({}), shellProxyEnvSync: () => ({}) }));

import { runChunkReview, runChunkReviewWithJudgment } from "../src/auto-build/chunk-review/index.js";
import type { JudgmentHook } from "../src/auto-build/chunk-review/judgment-hook.js";
import type { BuildExecRunner } from "../src/auto-build/chunk-review/gate-build-exec.js";
import type { ChunkJudge } from "../src/auto-build/chunk-review/chunk-verdict.js";
import { discoverCommands, findStaticEntry, runBuildExecGate } from "../src/auto-build/chunk-review/gate-build-exec.js";
import { structureCheckCommand } from "../src/app-scaffold/project-kit.js";
import { SANDBOX_PROOF_PENDING_RETRY } from "../src/sandbox/index.js";
import { chunkReportOf, renderChunkReport } from "../src/auto-build/chunk-review/chunk-report.js";
import { gateDoneWhen } from "../src/auto-build/chunk-review/gate-done-when.js";
import { gateAdditiveDiff, gatePhaseGate } from "../src/auto-build/chunk-review/gates.js";
import type { ChunkReportCall } from "../src/auto-build/agents/agent-report.js";
import type { ParsedChunk, ParsedPlan } from "../src/auto-build/plan-parser.js";

const CHUNK: ParsedChunk = {
  number: 12,
  title: "Public booking page UI",
  phase: "Phase X — Test",
  klass: "trunk",
  slice: "the booking page",
  dependsOn: [],
  scenarios: "—",
  doneWhen: "integration test against the booking page returns 200 and hides conflicting slots.",
  rawSection: "",
};

function emptyPlan(chunk: ParsedChunk): ParsedPlan {
  return {
    title: "Test plan",
    chunks: [chunk],
    phaseGatesRawSection: "",
    launchReadinessRows: [],
  };
}

/** What a worker that finished delivers with chunk_report. */
const done = (over: Partial<ChunkReportCall> = {}): ChunkReportCall => ({
  status: "done", doneWhen: "met", note: "Booking page renders; 18/18 tests pass.", specGaps: "",
  launchReadiness: [], machineBlocked: [], ownerQuestion: "", ...over,
});
const stopped = (over: Partial<ChunkReportCall> = {}): ChunkReportCall => done({ status: "blocked", doneWhen: "unmet", ...over });

const review = (report?: ChunkReportCall, changed?: string[]) =>
  runChunkReview({ chunk: CHUNK, allChunks: [CHUNK], plan: emptyPlan(CHUNK), report, changed });

const reviewWork = (report: ChunkReportCall | undefined, hook?: JudgmentHook, exec: BuildExecRunner = async () => null) =>
  runChunkReviewWithJudgment(
    { chunk: CHUNK, allChunks: [CHUNK], plan: emptyPlan(CHUNK), report, projectDir: "/tmp/unused-by-stub" },
    hook, undefined, exec,
  );

describe("chunkReportOf: the review's reading of what the worker delivered", () => {
  it("carries the typed fields, and each launch-readiness item with how to verify it", () => {
    const r = chunkReportOf(done({
      doneWhen: "deferred",
      specGaps: "the spec names no slot length",
      launchReadiness: [{ what: "Apple Sign In end to end", howToVerify: "set APPLE_* envs, run the OAuth round trip, assert a session cookie" }],
      ownerQuestion: "modal or page for the detail view?",
    }), ["src/page.tsx"]);
    expect(r).toMatchObject({
      reported: true, status: "done", doneWhen: "deferred-to-launch-readiness",
      specGaps: "the spec names no slot length", ownerQuestion: "modal or page for the detail view?",
      launchReadiness: "Apple Sign In end to end: set APPLE_* envs, run the OAuth round trip, assert a session cookie",
    });
  });

  // The files a chunk changed are read from git, never taken from the worker.
  it("takes the changed files it is given, whatever the worker said or did not say", () => {
    expect(chunkReportOf(done(), ["src/a.ts", "src/b.ts"]).changed).toEqual(["src/a.ts", "src/b.ts"]);
    expect(chunkReportOf(undefined, ["src/a.ts"]).changed).toEqual(["src/a.ts"]);
  });

  it("a worker that reported nothing reads as unknown, not as done and not as failed", () => {
    expect(chunkReportOf(undefined)).toEqual({
      reported: false, status: "unknown", doneWhen: "unknown", changed: [], specGaps: "", launchReadiness: "",
      note: "", machineBlocked: [], ownerQuestion: "",
    });
  });

  it("renders the report in labelled lines for whoever judges it, leaving out what is empty", () => {
    expect(renderChunkReport(chunkReportOf(undefined))).toBe("(the worker made no report)");
    expect(renderChunkReport(chunkReportOf(done()))).toBe("Status: done; done-when: met\nNote: Booking page renders; 18/18 tests pass.");
    const full = renderChunkReport(chunkReportOf(stopped({
      specGaps: "no slot length", machineBlocked: [{ check: "npm run check:kotlin", reason: "blocked by Application Control" }],
      ownerQuestion: "modal or page?",
    })));
    expect(full).toContain("Spec gaps: no slot length");
    expect(full).toContain("This machine refused: `npm run check:kotlin` (blocked by Application Control)");
    expect(full).toContain("Question for the owner: modal or page?");
  });
});

// A missing or badly shaped report used to be the first gate, and a worker was
// respawned to rewrite it. Its work is there to be measured either way.
describe("a worker that made no report", () => {
  it("is not sent back for it", async () => {
    const outcome = await review(undefined, ["src/page.tsx"]);
    expect(outcome.action).toBe("proceed");
    expect(outcome.findings).toEqual([]);
    expect(outcome.report.reported).toBe(false);
  });

  it("goes straight to the measured checks: the build check runs on its work and decides", async () => {
    const ran = vi.fn<BuildExecRunner>(async () => null);
    expect((await reviewWork(undefined, undefined, ran)).action).toBe("proceed");
    expect(ran).toHaveBeenCalledTimes(1);
    const failing: BuildExecRunner = async () => ({ gate: "build-exec", action: "halt", reasoning: "`npm test` exited 1" });
    expect((await reviewWork(undefined, undefined, failing)).action).toBe("halt");
  });
});

// Each of these sentences once held a chunk or halted a build on a regex over
// the worker's note: a deferral phrase beside "met", a "two options" fork, a
// Constitution reference beside "fallback", the word "credentials", a
// launch-readiness item that read as vague. A note is a claim; the skeptic and
// the held-out scenarios judge whether the done-when is met.
describe("how a report is worded decides nothing", () => {
  it.each([
    "Token mirror implemented. Integration test not run; launch-readiness deferred.",
    "Shipped, but two options for the edge case: A or B, your call.",
    "Shipped. Constitution #8 concern: there is a silent fallback to defaults.",
    "Build fails solely on missing Supabase credentials (runtime infra, not code).",
    "none observed",
    "I skipped the e2e run and was not able to run the device test.",
  ])("a finished worker whose note says %j is not held or halted for the words", async (note) => {
    const outcome = await review(done({ note }));
    expect(outcome.action).toBe("proceed");
    expect(outcome.findings).toEqual([]);
    expect(outcome.report.note).toBe(note);
  });

  it("a deferral is the worker's typed word, however the plan's done-when is worded", async () => {
    const deferred = done({ doneWhen: "deferred", launchReadiness: [{ what: "live check", howToVerify: "something about staging" }] });
    expect(gateDoneWhen(chunkReportOf(deferred))).toBeNull();
    expect((await review(deferred)).action).toBe("proceed");
  });
});

describe("the worker's own typed word that it stopped", () => {
  // A blocked worker once went straight to a halt for "user attention"; it goes
  // to the lead or the advisor, and only they stop a build.
  it("blocked goes back with what to do, never a halt from the gate", async () => {
    const f = gateDoneWhen(chunkReportOf(stopped({ note: "missing creds" })))!;
    expect(f).toMatchObject({ gate: "done-when", action: "push_back" });
    expect((await review(stopped())).action).toBe("push_back");
  });

  // label-check-sol chunk 1 (2026-11-24): the phone dropped off ADB, the
  // worker reported partial, and the build halted for the owner.
  it("a worker that lost the device is told how to defer the device run", () => {
    const f = gateDoneWhen(chunkReportOf(stopped({
      status: "partial", note: "The release APK built and installed. On the retry after unlock, ADB no longer listed the phone.",
    })))!;
    expect(f.action).toBe("push_back");
    expect(f.reasoning).toContain("a phone or emulator that is not reachable");
    expect(f.reasoning).toContain("launch_readiness");
    expect(f.reasoning).toContain("ADB no longer listed the phone");
  });

  // label-check-sol (2026-11-24): every check run, the app seen on an
  // emulator, and partial only because the worker could not dispatch the
  // skeptic the engine runs next. The review that follows decides.
  it("partial with its done-when met is left to the engine's review", () => {
    expect(gateDoneWhen(chunkReportOf(done({ status: "partial", note: "could not dispatch a skeptic" })))).toBeNull();
  });

  it("done-when unmet reads as stopped, whatever status is beside it", () => {
    // report-tools.ts rejects done + unmet when the worker calls; the gate still
    // reads unmet as stopped for any report that carries it.
    expect(gateDoneWhen(chunkReportOf({ ...done(), status: "partial", doneWhen: "unmet" }))!.action).toBe("push_back");
    expect(gateDoneWhen(chunkReportOf({ ...done(), doneWhen: "unmet" }))!.action).toBe("push_back");
  });

  // Jul 2 2026 food-truck run: chunk 2 halted with only "STATUS=blocked; needs
  // user attention"; the blocker lived in a finished agent's session.
  it("the reason carries the worker's note, its spec gap and its question for the owner", () => {
    const f = gateDoneWhen(chunkReportOf(stopped({
      note: "write gate rejected leaflet CSS from cdnjs",
      specGaps: "the spec does not say whether the map may self-host leaflet assets",
      ownerQuestion: "self-host the map assets?",
    })))!;
    expect(f.reasoning).toContain("write gate rejected leaflet CSS");
    expect(f.reasoning).toContain("self-host leaflet assets");
    expect(f.reasoning).toContain("Question for the owner: self-host the map assets?");
  });

  // Jul 2 2026, food-truck chunk 2: a worker stopped on missing Supabase keys
  // and the owner typed the fake-keys recovery by hand. Every stopped worker
  // is told it now; no wording has to match for it to be said.
  it("every stopped worker is told the placeholder-credentials recovery and where an owner's question goes", () => {
    for (const note of ["Build fails on missing Supabase env vars.", "The detail view could be a modal or a page."]) {
      const f = gateDoneWhen(chunkReportOf(stopped({ note })))!;
      expect(f.reasoning).toContain("placeholder");
      expect(f.reasoning).toContain("launch_readiness");
      expect(f.reasoning).toContain("goes in owner_question");
      expect(f.reasoning).toContain("machine_blocked");
    }
  });
});

// What a machine refuses is nobody's to fix in the build: it takes the road
// the build check's own refusal finding takes (the lead, or the owner).
describe("a command the worker says this machine refused", () => {
  const kotlin = { check: "npm run check:kotlin", reason: "tree-sitter-kotlin.node was blocked by Application Control" };

  it("stops the chunk as build-refused, naming the command, when the worker could not finish", () => {
    const f = gateDoneWhen(chunkReportOf(stopped({ machineBlocked: [kotlin] })))!;
    expect(f).toMatchObject({ gate: "build-refused", action: "push_back", refused: { command: "npm run check:kotlin" } });
    expect(f.refused!.what).toContain("by the worker's account");
    expect(f.reasoning).toContain("No worker can change the machine.");
  });

  // Checked against the worker's own calls when its run is there: a worker
  // that misread its test's failure as the machine's would stop the build for
  // someone who can do nothing about it.
  const ranKotlin = (output: string): ChatCompletionMessageParam[] => [
    { role: "assistant", content: null, tool_calls: [{ id: "k1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "npm run check:kotlin" }) } }] },
    { role: "tool", tool_call_id: "k1", content: output },
  ];
  const reviewWithRun = (report: ChunkReportCall, transcript: ChatCompletionMessageParam[]) =>
    runChunkReview({ chunk: CHUNK, allChunks: [CHUNK], plan: emptyPlan(CHUNK), report, transcript });

  it("goes back to the worker when no call in its run shows the refusal", async () => {
    const outcome = await reviewWithRun(stopped({ machineBlocked: [kotlin] }), ranKotlin("error: unresolved reference: Slot\nexit code 1"));
    const f = outcome.findings.find((x) => x.gate === "done-when")!;
    expect(f.action).toBe("push_back");
    expect(f.reasoning).toContain("no call in its run shows that command refused");
    expect(outcome.findings.some((x) => x.gate === "build-refused")).toBe(false);
    expect(outcome.report.machineBlocked).toEqual([]);
  });

  it("stays build-refused when its run shows the machine refusing the command", async () => {
    const outcome = await reviewWithRun(stopped({ machineBlocked: [kotlin] }), ranKotlin("An Application Control policy has blocked this file."));
    expect(outcome.findings[0]).toMatchObject({ gate: "build-refused", refused: { command: "npm run check:kotlin" } });
  });

  it("is owed to the owner, with the chunk, when the worker finished the rest", async () => {
    expect(gateDoneWhen(chunkReportOf(done({ machineBlocked: [kotlin] })))).toBeNull();
    const outcome = await reviewWork(done({ machineBlocked: [kotlin] }));
    expect(outcome.action).toBe("proceed");
    expect(outcome.owed).toEqual([{
      check: "refused, by the worker's account: npm run check:kotlin",
      why: "the worker says this machine refused `npm run check:kotlin`: tree-sitter-kotlin.node was blocked by Application Control",
    }]);
  });
});

describe("a question only the owner can answer", () => {
  it("does not hold a finished chunk: it lands with the question on the owner's list", async () => {
    const outcome = await reviewWork(done({ ownerQuestion: "modal or page for the detail view?" }));
    expect(outcome.action).toBe("proceed");
    expect(outcome.owed).toEqual([{ check: "owner question", why: "the worker asks the owner: modal or page for the detail view?" }]);
  });

  it("a finished chunk with nothing to ask owes nothing", async () => {
    expect((await reviewWork(done())).owed).toBeUndefined();
  });
});

// The spec-gap hook reads the chunk's changed files against the constitution:
// it catches a rule the worker never surfaced (a booking page that renders
// stale availability with no notice), which no field of a report can.
describe("the spec-gap judgment hook", () => {
  const STALE = "Stale-data warning: when a calendar connection is degraded the page must show a visible notice.";

  it("turns a proceed into amend_spec, with the gap on the report", async () => {
    const hook: JudgmentHook = async () => ({ specGap: STALE, reasoning: "Constitution #8: no silent failures." });
    const outcome = await reviewWork(done(), hook);
    expect(outcome.action).toBe("amend_spec");
    expect(outcome.report.specGaps).toContain("Stale-data");
    expect(outcome.reasoning).toContain("Constitution #8");
    expect(outcome.findings.find((f) => f.gate === "spec-gap-judgment")).toBeDefined();
  });

  it("returning null, or throwing, leaves the proceed intact", async () => {
    expect((await reviewWork(done(), async () => null)).action).toBe("proceed");
    expect((await reviewWork(done(), async () => { throw new Error("classifier down"); })).action).toBe("proceed");
  });

  // A judgment that gave no answer is a check not done, and the chunk's
  // record says so rather than reading as "no gap" (worker parity, gap 33).
  it("a judgment that did not run is on the chunk's record, and only then", async () => {
    const down = await reviewWork(done(), async () => { throw new Error("no first token in 30s"); });
    expect(down.owed).toContainEqual({ check: "spec-gap judgment", why: "the spec-gap judgment did not run: no first token in 30s" });
    expect((await reviewWork(done(), async () => null)).owed).toBeUndefined();
  });

  it("is not called when the worker's own word already sent the chunk back", async () => {
    const hook = vi.fn<JudgmentHook>(async () => ({ specGap: "should not apply", reasoning: "should not run" }));
    expect((await reviewWork(stopped(), hook)).action).toBe("push_back");
    expect(hook).not.toHaveBeenCalled();
  });
});

/** What the reviewing model says of an edit it is asked about. */
const reviewerSays = (verdict: "stricter" | "weaker") => askModel.mockResolvedValue(JSON.stringify({
  judged_whole_edit: true, weaker: verdict === "weaker",
  weakened: verdict === "weaker" ? [{ line: "session tokens must be hashed at rest", reason: "they may be stored as is" }] : [],
}));
beforeEach(() => { askModel.mockReset(); askModel.mockResolvedValue(null); });

describe("Additive-diff gate", () => {
  it("permits pure-addition diffs", async () => {
    const diff = [
      "--- a/spec/product.md",
      "+++ b/spec/product.md",
      "@@ -1,1 +1,2 @@",
      " existing line",
      "+new constraint: must hash session tokens at rest",
    ].join("\n");
    expect(await gateAdditiveDiff(diff)).toBeNull();
    expect(askModel).not.toHaveBeenCalled();
  });

  it("halts on a weakening diff (removing a 'must' constraint without replacement)", async () => {
    const diff = [
      "--- a/spec/product.md",
      "+++ b/spec/product.md",
      "@@ -1,2 +1,1 @@",
      " existing line",
      "-session tokens must be hashed at rest",
    ].join("\n");
    const finding = await gateAdditiveDiff(diff);
    expect(finding).not.toBeNull();
    expect(finding!.action).toBe("halt");
    expect(finding!.reasoning.toLowerCase()).toContain("weaken");
  });

  it("permits replacement-with-stricter-equivalent", async () => {
    reviewerSays("stricter");
    const diff = [
      "--- a/spec/product.md",
      "+++ b/spec/product.md",
      "@@ -1,1 +1,1 @@",
      "-session tokens are stored encrypted",
      "+session tokens must be hashed at rest with bcrypt; plaintext storage is forbidden",
    ].join("\n");
    const finding = await gateAdditiveDiff(diff);
    expect(finding).toBeNull();
  });

  it("asks about a diff that replaces one line and drops another, and halts on the dropped one", async () => {
    const diff = [
      "--- a/spec/product.md",
      "+++ b/spec/product.md",
      "@@ -1,2 +1,1 @@",
      "-the old loose rule",
      "+the rule is now must always enforce X",
      "-another constraint silently dropped",
    ].join("\n");
    askModel.mockResolvedValue(JSON.stringify({ judged_whole_edit: true, weaker: true, weakened: [{ line: "another constraint silently dropped", reason: "it is gone" }] }));
    const finding = await gateAdditiveDiff(diff);
    expect(finding).toMatchObject({ action: "halt" });
    expect(finding!.reasoning).toContain("silently dropped");
    expect(finding!.reasoning).not.toContain("the old loose rule");
    expect(JSON.parse(askModel.mock.calls[0][0].userPrompt).diff).toBe(diff);
  });
});

// The gate above only protects the spec if the review applies it to the diff
// the engine hands in.
describe("the review applies the additive-diff gate to a chunk's spec changes", () => {
  const specDiff = (...changes: string[]) =>
    ["--- a/spec/product.md", "+++ b/spec/product.md", "@@ -1,2 +1,2 @@", " # Sessions", ...changes].join("\n");
  const reviewSpec = (diff?: string) =>
    runChunkReview({ chunk: CHUNK, allChunks: [CHUNK], plan: emptyPlan(CHUNK), report: done(), specDiff: diff });

  it.each([
    ["removes a requirement", specDiff("-session tokens must be hashed at rest")],
    ["swaps a requirement for a weaker one", specDiff("-session tokens must be hashed at rest", "+session tokens may be stored as is")],
  ])("halts an otherwise clean chunk that %s, naming the spec change", async (_what, diff) => {
    reviewerSays("weaker");
    const outcome = await reviewSpec(diff);
    expect(outcome.action).toBe("halt");
    expect(outcome.findings.map((f) => f.gate)).toEqual(["additive-diff"]);
    expect(outcome.reasoning).toMatch(/spec/i);
    expect(outcome.reasoning).toContain("session tokens must be hashed at rest");
  });

  it.each([
    ["the mechanical review", (input: Parameters<typeof runChunkReview>[0], signal: AbortSignal) => runChunkReview(input, signal)],
    ["the whole review", (input: Parameters<typeof runChunkReview>[0], signal: AbortSignal) => runChunkReviewWithJudgment({ ...input, projectDir: "/tmp/unused-by-stub" }, undefined, signal, async () => null)],
  ])("a cancel ends %s while the model is still being asked", async (_what, run) => {
    askModel.mockImplementation(() => new Promise(() => {}));
    const stop = new AbortController();
    const reviewing = run({ chunk: CHUNK, allChunks: [CHUNK], plan: emptyPlan(CHUNK), report: done(), specDiff: specDiff("-Five attempts", "+Ten attempts") }, stop.signal);
    await vi.waitFor(() => expect(askModel).toHaveBeenCalledTimes(1));
    stop.abort();
    expect((await reviewing).reasoning).toContain("cancelled");
  });

  it.each([
    ["only adds to the spec", specDiff("+session tokens must be hashed at rest")],
    ["replaces a loose line with a stricter one", specDiff("-session tokens are stored encrypted", "+session tokens must be hashed at rest")],
    ["has no spec diff", undefined],
    ["has an empty spec diff", ""],
    ["has a whitespace-only spec diff", " \n\n"],
  ])("passes the same chunk when it %s", async (_what, diff) => {
    reviewerSays("stricter");
    expect(await reviewSpec(diff)).toMatchObject({ action: "proceed", findings: [] });
  });
});

// What stops a chunk before anything is built. The build check passes and the
// judge approves in every case here, so only the check under test can stop it.
describe("the review stops a chunk before its build", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "chunk-unbuilt-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const OURS = "export const slotMinutes = 30;";
  const THEIRS = "export const slotMinutes = 45;";
  const CONFLICTED = ["<<<<<<< HEAD", OURS, "=======", THEIRS, ">>>>>>> autobuild/c12-1", ""].join("\n");

  const reviewTree = async (files: Record<string, string>, over: { changed?: string[]; specDiff?: string } = {}) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const build = vi.fn<BuildExecRunner>(async () => null);
    const judge = vi.fn<ChunkJudge>(async () => ({
      scenarios: { status: "not-run", reason: "none due", scores: [] },
      skeptic: { status: "holds", finding: "" },
    }));
    const outcome = await runChunkReviewWithJudgment({
      chunk: CHUNK, allChunks: [CHUNK], plan: emptyPlan(CHUNK), report: done(), projectDir: dir,
      changed: Object.keys(files), chunkJudge: { judge, preSha: "abc", baseProjectDir: dir }, ...over,
    }, undefined, undefined, build);
    return { outcome, build, judge };
  };

  it("sends back a changed file that still holds conflict markers, naming it, with nothing built or judged", async () => {
    const { outcome, build, judge } = await reviewTree({ "slots.ts": CONFLICTED, "page.ts": OURS });
    expect(outcome.action).toBe("push_back");
    expect(outcome.reasoning).toContain("conflict markers");
    expect(outcome.reasoning).toContain("slots.ts");
    expect(outcome.reasoning).not.toContain("page.ts");
    // The second finding keeps the lead from landing it as if it had been judged.
    expect(outcome.findings.map((f) => f.gate)).toEqual(["worktree-merge", "chunk-unjudged"]);
    expect(build).not.toHaveBeenCalled();
    expect(judge).not.toHaveBeenCalled();
  });

  it.each([
    ["the conflict is resolved", { "slots.ts": THEIRS }, ["slots.ts"]],
    ["the markers are in a file the chunk did not change", { "slots.ts": THEIRS, "old.ts": CONFLICTED }, ["slots.ts"]],
    ["a heading is underlined with =======", { "notes.md": "Booking\n=======\n\nPick a slot.\n" }, ["notes.md"]],
    ["a string mentions the markers", { "merge.ts": 'const open = "<<<<<<< HEAD";\nconst close = ">>>>>>> main";\n' }, ["merge.ts"]],
  ] as Array<[string, Record<string, string>, string[]]>)("builds, judges and passes the chunk when %s", async (_what, files, changed) => {
    const { outcome, build, judge } = await reviewTree(files, { changed });
    expect(outcome).toMatchObject({ action: "proceed", findings: [] });
    expect(build).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("halts a chunk whose spec diff drops a requirement, with nothing built or judged", async () => {
    const specDiff = ["--- a/spec/product.md", "+++ b/spec/product.md", "@@ -1,2 +1,1 @@", " # Sessions", "-session tokens must be hashed at rest"].join("\n");
    const { outcome, build, judge } = await reviewTree({ "slots.ts": THEIRS }, { specDiff });
    expect(outcome.action).toBe("halt");
    expect(outcome.findings.map((f) => f.gate)).toEqual(["additive-diff"]);
    expect(build).not.toHaveBeenCalled();
    expect(judge).not.toHaveBeenCalled();
  });
});

describe("Phase-gate detector", () => {
  it("halts at the last chunk of a phase referenced in phase-gates section", () => {
    const c5: ParsedChunk = {
      number: 5, title: "last", phase: "Phase A — Foundation", klass: "trunk",
      slice: "", dependsOn: [], scenarios: "", doneWhen: "", rawSection: "",
    };
    const plan: ParsedPlan = {
      title: "P", chunks: [c5],
      phaseGatesRawSection: "## Phase verification gates\n\nAfter Phase A, drive scenarios at localhost:3000",
      launchReadinessRows: [],
    };
    const f = gatePhaseGate(c5, plan, [c5]);
    expect(f).not.toBeNull();
    expect(f!.action).toBe("halt");
    expect(f!.reasoning).toContain("Phase A");
  });

  // Shop Helper, 2026-11-28: five `## Phase` headings, no gates section, and
  // no phase was scored when it ended.
  it("scores a phase from its heading alone when the plan has no gates section", () => {
    const mk = (number: number, phase: string, scenarios: string): ParsedChunk =>
      ({ number, title: `c${number}`, phase, klass: "leaf", slice: "", dependsOn: [], scenarios, doneWhen: "", rawSection: "" });
    const chunks = [mk(1, "Phase A — Foundation", "—"), mk(2, "Phase B — Logic", "2, 3"), mk(3, "Phase B — Logic", "—"), mk(4, "Phase C — Finish", "12")];
    const plan: ParsedPlan = { title: "P", chunks, phaseGatesRawSection: "", launchReadinessRows: [] };
    expect(gatePhaseGate(chunks[2], plan, chunks)?.reasoning).toContain("Phase B");
    // Mid-phase, a phase naming no scenario, and the plan's last phase (the
    // finish judges the whole suite) are not.
    expect(gatePhaseGate(chunks[1], plan, chunks)).toBeNull();
    expect(gatePhaseGate(chunks[0], plan, chunks)).toBeNull();
    expect(gatePhaseGate(chunks[3], plan, chunks)).toBeNull();
    // A gates section still decides alone: it names A only.
    const withSection = { ...plan, phaseGatesRawSection: "After Phase A, drive scenarios" };
    expect(gatePhaseGate(chunks[2], withSection, chunks)).toBeNull();
  });

  it("does NOT halt on a mid-phase chunk", () => {
    const c1: ParsedChunk = { number: 1, title: "first", phase: "Phase A", klass: "trunk", slice: "", dependsOn: [], scenarios: "", doneWhen: "", rawSection: "" };
    const c2: ParsedChunk = { number: 2, title: "mid", phase: "Phase A", klass: "trunk", slice: "", dependsOn: [], scenarios: "", doneWhen: "", rawSection: "" };
    const plan: ParsedPlan = {
      title: "P", chunks: [c1, c2],
      phaseGatesRawSection: "## Phase verification gates\n\nAfter Phase A",
      launchReadinessRows: [],
    };
    expect(gatePhaseGate(c1, plan, [c1, c2])).toBeNull();
  });
});

// Regression (2026-07-03): the "says it's fixed but isn't" class. A worker
// that reports done about a build that fails (or a browser game that renders
// a blank canvas) once passed every check and committed to main. The build
// check observes behaviour; a clean report cannot proceed past what it saw.
describe("build-exec gate: observed failure overrides a clean report", () => {
  it("halts a clean report when the build-exec gate observes a real failure", async () => {
    // Sanity: by the report alone this is a clean proceed.
    expect((await review(done())).action).toBe("proceed");

    const failingExec: BuildExecRunner = async () => ({
      gate: "build-exec",
      action: "halt",
      reasoning: "`npm run build` exited 1 — the report claimed done but the command actually FAILS.",
    });
    const outcome = await reviewWork(done(), undefined, failingExec);
    expect(outcome.action).toBe("halt");
    expect(outcome.findings.find(g => g.gate === "build-exec")).toBeDefined();
    expect(outcome.reasoning).toContain("actually FAILS");
  });

  it("proceeds when the build-exec gate observes success (gate doesn't just halt everything)", async () => {
    expect((await reviewWork(done(), undefined, async () => null)).action).toBe("proceed");
  });

  it("runs BEFORE the LLM hook — a build failure halts even when the hook would proceed", async () => {
    const hook = vi.fn<JudgmentHook>(async () => null);
    const failingExec: BuildExecRunner = async () => ({
      gate: "build-exec", action: "halt", reasoning: "built page renders NOTHING — blank screen.",
    });
    expect((await reviewWork(done(), hook, failingExec)).action).toBe("halt");
    expect(hook).not.toHaveBeenCalled();
  });

  it("a passing structure check's size note rides the proceed outcome to the next chunk", async () => {
    const notingExec: BuildExecRunner = async (input) => {
      input.onStructureNote?.("nearing the size cap: src/game.ts: 330 code lines (cap 400)");
      return null;
    };
    const outcome = await reviewWork(done(), undefined, notingExec);
    expect(outcome.action).toBe("proceed");
    expect(outcome.structureNote).toContain("src/game.ts: 330 code lines");
    expect(outcome.findings.some((f) => f.gate === "build-exec")).toBe(false);
  });

  it("fails open — a crashing build-exec runner leaves the proceed intact, with the check owed", async () => {
    const outcome = await reviewWork(done(), undefined, async () => { throw new Error("playwright missing"); });
    expect(outcome.action).toBe("proceed");
    expect(outcome.owed?.[0]).toMatchObject({ check: "build and tests" });
  });

  it("does NOT run when the worker's own word already sent the chunk back", async () => {
    const trackingExec = vi.fn<BuildExecRunner>(async () => null);
    expect((await reviewWork(stopped(), undefined, trackingExec)).action).toBe("push_back");
    expect(trackingExec).not.toHaveBeenCalled();
  });
});

describe("build-exec gate: command + entry discovery (pure)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "buildexec-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("prefers build then test from package.json scripts", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "vite build", test: "vitest run", lint: "eslint" } }));
    expect(discoverCommands(dir)).toEqual(["npm run build", "npm test"]);
  });

  it("runs the project's own check script before its build and tests", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { check: "node scripts/check-size.mjs && tsc --noEmit", test: "node --test" } }));
    expect(discoverCommands(dir)).toEqual(["npm run check", "npm test"]);
  });

  it("returns [] when there's no project file — nothing to execution-verify", () => {
    expect(discoverCommands(dir)).toEqual([]);
  });

  // A builder's "tests pass" was checked for npm projects only (worker parity, gap 12).
  it("runs a Python, Go or Rust project's tests by its own runner", () => {
    writeFileSync(join(dir, "pytest.ini"), "[pytest]\n");
    expect(discoverCommands(dir)).toEqual(["python -m pytest -q"]);
    rmSync(join(dir, "pytest.ini"));
    writeFileSync(join(dir, "go.mod"), "module x\n");
    expect(discoverCommands(dir)).toEqual(["go test ./..."]);
    rmSync(join(dir, "go.mod"));
    writeFileSync(join(dir, "Cargo.toml"), "[package]\nname = \"x\"\n");
    expect(discoverCommands(dir)).toEqual(["cargo test"]);
  });

  it("runs a kit project's structure check first, package.json or not", () => {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "check-structure.mjs"), "// [--typescript <dir>]");
    expect(discoverCommands(dir)).toEqual([structureCheckCommand(dir)]);
    expect(structureCheckCommand(dir)).toMatch(/^node scripts\/check-structure\.mjs --typescript "/);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }));
    expect(discoverCommands(dir)).toEqual([structureCheckCommand(dir), "npm run build"]);
  });

  // label-check-sol wrote its own check at the kit's path; it reads its first
  // argument as the folder to check and was handed "--typescript" (2026-11-24).
  it("runs a project's own structure check as written, without the kit's flag", () => {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "check-structure.mjs"), "const target = process.argv[2] ? resolve(process.argv[2]) : root;");
    expect(structureCheckCommand(dir)).toBe("node scripts/check-structure.mjs");
  });

  it("returns only what exists (build without test)", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
    expect(discoverCommands(dir)).toEqual(["npm run build"]);
  });

  it("finds a dist/index.html static entry to smoke", () => {
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", "index.html"), "<canvas></canvas>");
    expect(findStaticEntry(dir)).toBe(join(dir, "dist", "index.html"));
  });

  it("returns null when there's no static entry — a server/CLI build has nothing to headless-load", () => {
    expect(findStaticEntry(dir)).toBeNull();
  });
});

describe("build-exec gate: the project's scripts run in the shell cage", () => {
  const CREDENTIAL = "BUILD_EXEC_TEST_API_KEY";
  const node = (script: string) => ({ cmd: process.execPath, args: ["-e", script] });
  /** The npm arguments of a wrapped spawn: npm by name, or on Windows node on npm's CLI script. */
  const npmArgs = ({ file, args }: { file: string; args: string[] }): string[] => {
    if (process.platform !== "win32") {
      expect(file).toBe("npm");
      return args;
    }
    expect(file).toMatch(/^[a-z]:\\.*\\node\.exe$/i);
    expect(args[0]).toMatch(/\\node_modules\\npm\\bin\\npm-cli\.js$/i);
    return args.slice(1);
  };
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "buildexec-cage-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "vite build", test: "vitest run" } }));
    seam.proofPending = false;
    seam.wrapped = [];
    seam.runInstead = node("");
    process.env[CREDENTIAL] = "sk-live-0123456789abcdef";
  });
  afterEach(async () => {
    delete process.env[CREDENTIAL];
    // A killed script holds its cwd until taskkill lands; only the async rm retries.
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("runs build then test as npm argv with no shell, on the scrubbed env", async () => {
    expect(await runBuildExecGate({ projectDir: dir })).toBeNull();
    expect(seam.wrapped.map(npmArgs)).toEqual([["run", "build"], ["test"]]);
    for (const { env } of seam.wrapped) {
      expect(env).toMatchObject({ CI: "1", FORCE_COLOR: "0" });
      expect(env[CREDENTIAL]).toBeUndefined();
    }
  });

  // The check names TypeScript's folder in quotes; split on spaces, the script
  // got the quotes as part of the path and failed (label-check-sol, 2026-11-24).
  it("hands a kit project's structure check its TypeScript folder as one argument, without quotes", async () => {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "check-structure.mjs"), "// [--typescript <dir>]");
    expect(await runBuildExecGate({ projectDir: dir })).toBeNull();
    const { args } = seam.wrapped[0];
    const at = args.indexOf("--typescript");
    if (at < 0) return; // no TypeScript of its own to name on this install
    expect(args[at + 1]).not.toMatch(/"/);
    expect(args[at + 1]).toMatch(/typescript$/);
  });

  it("sends the chunk back on a failing script, quoting its output in arrival order", async () => {
    seam.runInstead = node("console.log('compiling'); setTimeout(() => { console.error('error TS2345'); process.exit(1); }, 50)");
    const finding = await runBuildExecGate({ projectDir: dir });
    expect(finding?.action).toBe("push_back");
    expect(finding?.reasoning).toMatch(/^`npm run build` exited 1 .*compiling\s+error TS2345/s);
  });

  // Nothing runs outside the cage; and a harness that cannot run the build
  // neither passes the chunk nor stops the whole build: it is on the record.
  it("fails closed while the Windows cage proof is pending: nothing runs, and the chunk is recorded unverified", async () => {
    seam.proofPending = true;
    const unverified: string[] = [];
    const finding = await runBuildExecGate({ projectDir: dir, onUnverified: (n) => { unverified.push(n); } });
    expect(finding).toBeNull();
    // Every command is tried and named: one that could not run does not hide the next.
    expect(unverified[0]).toContain("`npm run build` could not run");
    expect(unverified[0]).toContain(SANDBOX_PROOF_PENDING_RETRY);
    expect(seam.wrapped).toEqual([]);
  });

  it("an abort mid-script stops it with no halt: the build was not observed failing", async () => {
    seam.runInstead = node("setInterval(() => {}, 1000)");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    expect(await runBuildExecGate({ projectDir: dir, signal: controller.signal })).toBeNull();
    expect(seam.wrapped).toHaveLength(1);
  });
});
