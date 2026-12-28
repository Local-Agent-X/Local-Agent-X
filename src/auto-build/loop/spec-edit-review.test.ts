// A worker that edits spec/, from its commit to the review: git's own diff,
// in a real repository, reaches the reviewing model with the text around the
// change, and an edit that passed is not judged again in the chunk's fix rounds.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ParsedChunk, ParsedPlan } from "../plan-parser.js";

const { ask, work } = vi.hoisted(() => ({ ask: vi.fn(), work: vi.fn() }));
vi.mock("../../classifiers/classify-with-llm.js", () => ({
  // Only the spec review is asked here; the advisor gets no answer.
  classifyWithLLM: async (o: { category: string; userPrompt: string; parse: (raw: string) => unknown }) =>
    o.category === "spec-edit-review" ? o.parse(await ask(JSON.parse(o.userPrompt).diff)) : null,
}));
vi.mock("../agents/chunk-runner.js", async (original) => ({ ...(await original<object>()), runChunkAgent: work }));

import { applyAdditiveSpecAmendment } from "../loop-effects.js";
import { buildChunkWithRetry } from "./chunk-attempt.js";

const NOT_WEAKER = JSON.stringify({ judged_whole_edit: true, weaker: false, weakened: [] });
const SPEC = ["Limits for guests", "", ...Array.from({ length: 8 }, (_, i) => `Rule ${i + 1} holds.`), "Five attempts.", ""];

let dir: string;
let sha: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const spec = (name: string) => join(dir, "spec", name);

beforeEach(() => {
  vi.stubEnv("LAX_SANDBOX", "host");
  dir = mkdtempSync(join(tmpdir(), "spec-edit-"));
  mkdirSync(join(dir, "spec"));
  writeFileSync(spec("product.md"), SPEC.join("\n"));
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "core.autocrlf", "false");
  git("add", ".");
  git("commit", "-qm", "spec");
  sha = git("rev-parse", "HEAD");
  ask.mockReset().mockResolvedValue(NOT_WEAKER);
  work.mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The chunk's attempts, by a worker that makes `edit` and then says it is blocked, so a fix round follows. */
function build(edit: () => unknown, preSha = sha) {
  work.mockImplementation(async () => {
    await edit();
    return { exitCode: 0, durationMs: 1, stdout: "", chunkReport: { status: "blocked", doneWhen: "unmet", note: "stuck", specGaps: "", launchReadiness: [], machineBlocked: [], ownerQuestion: "" } };
  });
  const chunk = { number: 1, title: "Limits", phase: "Phase A", klass: "leaf", slice: "limits", dependsOn: [], scenarios: "", doneWhen: "limits hold", rawSection: "" } as unknown as ParsedChunk;
  const last = { ...chunk, number: 2 };
  const plan = { title: "Plan", chunks: [chunk, last], phaseGatesRawSection: "", launchReadinessRows: [] } as unknown as ParsedPlan;
  return buildChunkWithRetry({ opts: { projectDir: dir, planPath: join(dir, "spec", "plan.md"), plan } as never, chunk, totalChunks: 2, emit: () => {}, preSha, priorOutcomes: [] });
}

it("shows the reviewer the heading ten lines above, and judges an edit that passed once for all rounds", async () => {
  const { finalOutcome } = await build(() => writeFileSync(spec("product.md"), SPEC.join("\n").replace("Five", "Three")));
  expect(work.mock.calls.length).toBeGreaterThan(1);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ask.mock.calls[0][0]).toContain(" Limits for guests\n");
  expect(ask.mock.calls[0][0]).toContain("-Five attempts.\n+Three attempts.\n");
  expect(finalOutcome.findings.map((f) => f.gate)).not.toContain("additive-diff");
});

it("judges the same edit again in another chunk", async () => {
  const edit = () => writeFileSync(spec("product.md"), SPEC.join("\n").replace("Five", "Three"));
  await build(edit);
  await build(edit);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("asks nothing about the engine's own amendment to a file with no final newline", async () => {
  writeFileSync(spec("build-state.md"), "# Build state\n- backups run nightly");
  git("add", ".");
  git("commit", "-qm", "state");
  let amended = false;
  const { finalOutcome } = await build(async () => {
    if (amended) return;
    amended = true;
    expect(await applyAdditiveSpecAmendment(dir, { number: 1, title: "Limits" } as ParsedChunk, "limits are per guest")).toMatchObject({ ok: true });
  }, git("rev-parse", "HEAD"));
  expect(git("diff", "--", "spec")).toContain("-- backups run nightly");
  expect(ask).not.toHaveBeenCalled();
  expect(finalOutcome.findings.map((f) => f.gate)).not.toContain("additive-diff");
});

it("halts when a removal could sit behind what git's output was cut at", async () => {
  writeFileSync(spec("a.md"), "a\n");
  git("add", ".");
  git("commit", "-qm", "a");
  const { finalAction, finalOutcome } = await build(() => {
    writeFileSync(spec("a.md"), `a\n${`${"x".repeat(99)}\n`.repeat(110_000)}`);
    writeFileSync(spec("product.md"), "Any number of attempts.\n");
  }, git("rev-parse", "HEAD"));
  expect(finalAction).toBe("halt");
  expect(finalOutcome.reasoning).toContain("its end was not seen");
  expect(ask).not.toHaveBeenCalled();
});

it("judges the spec again when a fix round changed it", async () => {
  let round = 0;
  await build(() => writeFileSync(spec("product.md"), SPEC.join("\n").replace("Five", `${++round}`)));
  expect(ask).toHaveBeenCalledTimes(work.mock.calls.length);
});

it.each<[string, () => void, string]>([
  ["deletes a spec file", () => rmSync(spec("product.md")), "deleted"],
  ["renames a spec file", () => { renameSync(spec("product.md"), spec("other.md")); git("add", "-A"); }, "renamed"],
  ["switches a spec file's diff off", () => { writeFileSync(spec(".gitattributes"), "*.md -diff\n"); writeFileSync(spec("product.md"), "Any number of attempts.\n"); }, "switched off"],
  ["rewrites a spec file as binary", () => writeFileSync(spec("product.md"), "Any number of attempts.\n\0"), "binary"],
])("halts a worker that %s, with no call", async (_what, edit, why) => {
  const { finalAction, finalOutcome } = await build(edit);
  expect(finalAction).toBe("halt");
  expect(finalOutcome.reasoning).toContain(why);
  expect(ask).not.toHaveBeenCalled();
});

it("halts when git cannot say what changed in the spec", async () => {
  const { finalAction, finalOutcome } = await build(() => {}, "0123456789012345678901234567890123456789");
  expect(finalAction).toBe("halt");
  expect(finalOutcome.reasoning).toContain("git diff failed");
});
