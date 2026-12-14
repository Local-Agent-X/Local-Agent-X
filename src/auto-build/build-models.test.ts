// The boss and worker models a project's builds run on (worker-parity.md, chunk 16).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILD_MODELS_FILE, bossJudgmentProvider, buildModelsFromArgs, hybridNotice, privateBuildRefusal, readBuildModels, saveBuildModels,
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
