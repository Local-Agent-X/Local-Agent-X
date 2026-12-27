// The boss and worker models a project's builds run on (worker-parity.md, chunk 16).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const boss = vi.hoisted(() => ({ answer: null as string | null, asked: [] as Array<{ provider?: string; model?: string }> }));
vi.mock("../classifiers/classify-with-llm.js", () => ({
  classifyWithLLM: async (o: { providerOverride?: { provider?: string; model?: string }; parse: (r: string) => unknown }) => {
    boss.asked.push({ provider: o.providerOverride?.provider, model: o.providerOverride?.model });
    return boss.answer === null ? null : o.parse(boss.answer);
  },
}));
vi.mock("../auth/resolve.js", async (orig) => ({ ...(await orig<object>()), resolveCredential: async () => ({ credential: "k" }) }));
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILD_MODELS_FILE, bossJudgmentProvider, handsOff, workerModelFor, bossUnreachable, buildProjectDir, runInBuildOf, buildModelsFromArgs, hybridNotice, privateBuildRefusal, readBuildModels, saveBuildModels, settleBuildModels,
} from "./build-models.js";
import { isEngineStateEntry } from "./engine-state-files.js";
import { markSessionPrivate } from "../session/private-session.js";

let dir: string;
const before = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-build-models-"));
  process.env.LAX_DATA_DIR = join(dir, "data");
});
afterEach(() => {
  if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before;
  rmSync(dir, { recursive: true, force: true });
});

const opus = { provider: "anthropic" as const, model: "claude-opus-5-5" };
const qwen = { provider: "local" as const, model: "qwen3.8:27b" };

describe("a project's build models", () => {
  it("are kept with the project until changed, one at a time", () => {
    const first = buildModelsFromArgs(dir, "anthropic/claude-opus-5-5", "local/qwen3.8:27b");
    expect(first).toEqual({ models: { boss: opus, worker: qwen }, changed: true });
    saveBuildModels(dir, (first as { models: object }).models);
    expect(readBuildModels(dir)).toEqual({ boss: opus, worker: qwen });

    expect(buildModelsFromArgs(dir, undefined, undefined)).toEqual({ models: { boss: opus, worker: qwen }, changed: false });
    expect(buildModelsFromArgs(dir, undefined, "local/gemma4:31b")).toEqual({
      models: { boss: opus, worker: { provider: "local", model: "gemma4:31b" } }, changed: true,
    });
  });

  it("names a bad argument, and reads an unreadable file as no choice", () => {
    expect(buildModelsFromArgs(dir, "nope/x", undefined)).toEqual({ error: expect.stringMatching(/^boss_model: .*unknown provider/) });
    writeFileSync(join(dir, BUILD_MODELS_FILE), "{not json");
    expect(readBuildModels(dir)).toEqual({});
  });

  it("naming a provider LAX does not have refuse the build instead of running it on another", async () => {
    const kept = JSON.stringify({ worker: { provider: "cerebras", model: "gpt-oss-120b" }, boss: opus });
    writeFileSync(join(dir, BUILD_MODELS_FILE), kept);
    const start = settleBuildModels(dir, "chat-x", undefined, undefined);
    expect(start).toMatchObject({ refused: { content: expect.stringMatching(/worker model is cerebras\/gpt-oss-120b.*not available/) } });
    expect(readFileSync(join(dir, BUILD_MODELS_FILE), "utf8")).toBe(kept);
    // Another pick for that role starts it, and is kept.
    expect(settleBuildModels(dir, "chat-x", undefined, "local/qwen3.8:27b")).toEqual({ models: { boss: opus, worker: qwen } });
    expect(readBuildModels(dir)).toEqual({ boss: opus, worker: qwen });
  });

  it("stay out of the project's commits and sync", () => {
    expect(isEngineStateEntry(BUILD_MODELS_FILE, false)).toBe(true);
  });

  it("say plainly what a cloud boss of local workers sees, and nothing otherwise", () => {
    expect(hybridNotice({ boss: opus, worker: qwen })).toMatch(/spec, the plan, each worker's report, the code they change .* screenshots/);
    expect(hybridNotice({ boss: opus, worker: opus })).toBe("");
    expect(hybridNotice({ boss: qwen, worker: qwen })).toBe("");
    expect(hybridNotice({})).toBe("");
  });

  it("a private chat's build is refused on a cloud model before it starts", () => {
    markSessionPrivate("chat-p");
    expect(privateBuildRefusal("chat-p", { boss: opus, worker: qwen })).toMatch(/private.*for the boss/);
    expect(privateBuildRefusal("chat-p", { boss: qwen, worker: qwen })).toBeNull();
    expect(privateBuildRefusal("chat-other", { boss: opus, worker: opus })).toBeNull();
  });

  it("a local boss needs no credential; no boss means the default", async () => {
    expect(await bossJudgmentProvider(dir)).toBeUndefined();
    saveBuildModels(dir, { boss: qwen });
    expect(await bossJudgmentProvider(dir)).toEqual({ provider: "local", apiKey: "ollama", model: "qwen3.8:27b" });
    expect(JSON.parse(readFileSync(join(dir, BUILD_MODELS_FILE), "utf8"))).toEqual({ boss: qwen });
  });
});

describe("the cloud hand-off for a chunk a local worker failed twice", () => {
  it("is off until the owner sets one; `off` clears it; it must be a cloud model", () => {
    saveBuildModels(dir, { worker: qwen });
    expect(workerModelFor(dir, 5)).toEqual(qwen);
    const on = buildModelsFromArgs(dir, undefined, undefined, "anthropic/claude-opus-5-5");
    expect(on).toEqual({ models: { worker: qwen, handoff: opus }, changed: true });
    saveBuildModels(dir, (on as { models: object }).models);
    expect(buildModelsFromArgs(dir, undefined, undefined)).toEqual({ models: { worker: qwen, handoff: opus }, changed: false });
    expect(buildModelsFromArgs(dir, undefined, undefined, "off")).toEqual({ models: { worker: qwen }, changed: true });
    expect(buildModelsFromArgs(dir, undefined, undefined, "local/qwen3.8:27b")).toEqual({ error: expect.stringMatching(/^handoff_model: name a cloud model/) });
  });

  it("takes the chunk from the second failure, and only from a local worker", () => {
    saveBuildModels(dir, { worker: qwen, handoff: opus });
    expect(workerModelFor(dir, 0)).toEqual(qwen);
    expect(workerModelFor(dir, 1)).toEqual(qwen);
    expect(workerModelFor(dir, 2)).toEqual(opus);
    expect(handsOff({ worker: opus, handoff: opus }, 3)).toBe(false);
    expect(handsOff({ handoff: opus }, 3)).toBe(false);
  });

  it("a private chat's build cannot keep a cloud hand-off", () => {
    markSessionPrivate("chat-private-handoff");
    expect(privateBuildRefusal("chat-private-handoff", { boss: qwen, worker: qwen, handoff: opus })).toMatch(/hand-off worker \(or turn it off\)/);
  });
});

describe("inside a build", () => {
  it("the choice is read from the build's own project, never a worktree's (they carry no engine files)", () => {
    expect(buildProjectDir("/tmp/worktree")).toBe("/tmp/worktree");
    expect(runInBuildOf(dir, () => buildProjectDir("/tmp/worktree"))).toBe(dir);
  });

  it("a cloud boss that a one-line request gets no answer from pauses the build, named; one that answers does not", async () => {
    saveBuildModels(dir, { boss: opus, worker: qwen });
    boss.answer = null;
    expect(await bossUnreachable(dir)).toMatch(/^The boss model, claude-opus-5-5, could not be reached/);
    expect(boss.asked.at(-1)).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    boss.answer = "OK";
    expect(await bossUnreachable(dir)).toBeNull();
  });

  it("a boss on a provider LAX does not have pauses the build saying so, without a request", async () => {
    writeFileSync(join(dir, BUILD_MODELS_FILE), JSON.stringify({ boss: { provider: "cerebras", model: "gpt-oss-120b" } }));
    boss.asked.length = 0;
    expect(await bossUnreachable(dir)).toMatch(/"cerebras" is not available/);
    expect(boss.asked).toEqual([]);
  });

  it("only a cloud boss is checked for an outage: a local or absent one never pauses the build", async () => {
    expect(await bossUnreachable(dir)).toBeNull();
    saveBuildModels(dir, { boss: qwen, worker: qwen });
    expect(await bossUnreachable(dir)).toBeNull();
  });
});
