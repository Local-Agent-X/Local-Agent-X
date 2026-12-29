import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAriRequired } from "../../ari-kernel/state.js";
import { AGENT_IN_COMMAND, saveProfileName } from "../../autonomy/profile-store.js";
import { DEFAULT_PROFILE, PROFILE_NAMES } from "../../autonomy/profiles.js";
import { _clearDedupCacheForTests } from "../../tool-execution/dedup-cache.js";
import { MemoryIndex } from "../../memory/index.js";
import { authorizeTestFactMutations } from "../../memory/test-promotion.test-helper.js";
import { createFactsTools } from "../../memory/tools/facts.js";
import type { ToolDefinition } from "../../types.js";
import { selfTestFact } from "./memory-canary-fact.js";
import { getMemoryCanaryStatus, makeRunMemoryCanary } from "./memory-canary.js";

let dir: string;
let memory: MemoryIndex;

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));

beforeEach(() => {
  _clearDedupCacheForTests();
  dir = mkdtempSync(join(tmpdir(), "memory-canary-"));
  memory = new MemoryIndex(dir, { minScore: -1 });
});

afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
  saveProfileName(DEFAULT_PROFILE);
});

function canaryWith(tools: ToolDefinition[], broadcasts: Record<string, unknown>[]) {
  return makeRunMemoryCanary({
    security: undefined as never,
    toolPolicy: undefined as never,
    allAgentTools: tools,
    memory,
    broadcast: (frame) => broadcasts.push(frame as unknown as Record<string, unknown>),
  });
}

describe("memory-write canary", () => {
  it("reports failing (and broadcasts) when the write path is broken, then recovers", async () => {
    const realTools = createFactsTools(memory) as unknown as ToolDefinition[];
    const brokenTools = realTools.map((tool) =>
      tool.name === "remember"
        ? { ...tool, execute: async () => ({ content: "BLOCKED: simulated pipeline breakage", isError: true }) }
        : tool,
    );
    const broadcasts: Record<string, unknown>[] = [];

    await canaryWith(brokenTools, broadcasts)();
    let status = getMemoryCanaryStatus();
    expect(status.state).toBe("failing");
    expect(status.failure).toMatch(/simulated pipeline breakage/);
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({ type: "system_health", subsystem: "memory-writes", state: "failing" });

    await canaryWith(realTools, broadcasts)();
    status = getMemoryCanaryStatus();
    expect(status.state, status.failure).toBe("ok");
    expect(status.consecutiveFailures).toBe(0);
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]).toMatchObject({ type: "system_health", subsystem: "memory-writes", state: "ok" });
    // Round trip cleaned up after itself — no canary fact left behind.
    expect(memory.recallByKind("observation")).toHaveLength(0);
  });

  it("healthy runs stay silent (no broadcast spam)", async () => {
    const broadcasts: Record<string, unknown>[] = [];
    const run = canaryWith(createFactsTools(memory) as unknown as ToolDefinition[], broadcasts);
    await run();
    await run();
    expect(getMemoryCanaryStatus().state).toBe("ok");
    expect(broadcasts).toHaveLength(0);
  });

  it.each([...PROFILE_NAMES, AGENT_IN_COMMAND] as const)("passes whatever the user chose to be asked before: %s", async (profile) => {
    saveProfileName(profile, profile === AGENT_IN_COMMAND);
    const broadcasts: Record<string, unknown>[] = [];
    await canaryWith(createFactsTools(memory) as unknown as ToolDefinition[], broadcasts)();
    const status = getMemoryCanaryStatus();
    expect(status.state, status.failure).toBe("ok");
    expect(broadcasts).toHaveLength(0);
    expect(memory.recallByKind("observation")).toHaveLength(0);
  });

  it("removes the test facts earlier runs left behind, and nothing that only quotes one", async () => {
    authorizeTestFactMutations(memory);
    const quoted = `The user saw "${selfTestFact("abc-def")}" in Settings`;
    memory.rememberFact(quoted, { kind: "world" });
    const run = canaryWith(createFactsTools(memory) as unknown as ToolDefinition[], []);
    for (const nonce of ["my1-a1", "my2-b2", "my3-c3"]) memory.rememberFact(selfTestFact(nonce), { kind: "observation" });
    await run();
    expect(memory.recallByKind("observation")).toHaveLength(0);
    memory.rememberFact(selfTestFact("my4-d4"), { kind: "observation" });
    await run();
    expect(memory.recallByKind("observation")).toHaveLength(0);
    expect(memory.recallByKind("world").map((f) => f.content)).toEqual([quoted]);
  });
});
