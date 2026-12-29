import { existsSync, lstatSync, readFileSync, readlinkSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { runQualificationCli, sanitizedScorecard } from "../scripts/local-qualification/cli.js";
import { qualificationChildEnv } from "../scripts/local-qualification/child-env.js";
import { RealQualificationDriver } from "../scripts/local-qualification/real-driver.js";
import { readQualificationConfig, runQualification } from "../scripts/local-qualification/run.js";
import {
  CSS_DEFINITION_PATH,
  FILE_NAVIGATION_TARGET_APP,
  FOOTER_MARKER,
} from "../scripts/local-qualification/file-navigation.js";
import type {
  CertificationResult,
  ChatResult,
  CompactionResult,
  FileNavigationResult,
  FileNavigationScenarioId,
  QualificationDriver,
  QualificationStageName,
  RuntimeStatus,
} from "../scripts/local-qualification/types.js";
import { FakeOllamaQualificationService } from "./helpers/fake-ollama-qualification.js";

const STAGES: QualificationStageName[] = [
  "isolated_boot", "passive_pre_certification", "operator_certification", "status_reads",
  "chat_sse", "workspace_read", "file_navigation", "compaction", "restart_restore", "continuity",
];

const NAVIGATION_ANSWERS: Record<FileNavigationScenarioId, string> = {
  find_app_by_fuzzy_name: `workspace/apps/${FILE_NAVIGATION_TARGET_APP}`,
  read_file_section: `The footer says: ${FOOTER_MARKER}`,
  grep_for_symbol: `workspace/${CSS_DEFINITION_PATH}`,
};

const SCENARIOS = [
  "baseline_marker", "strict_json_schema", "required_tool_call",
  "tool_result_continuation", "context_degradation",
];

function repoSurface(): unknown {
  const workspace = resolve("workspace");
  let workspaceState: unknown = { kind: "absent" };
  try {
    const stat = lstatSync(workspace);
    workspaceState = stat.isSymbolicLink()
      ? { kind: "link", target: readlinkSync(workspace), mtimeMs: stat.mtimeMs }
      : {
          kind: stat.isDirectory() ? "directory" : "file",
          mtimeMs: stat.mtimeMs,
          entries: stat.isDirectory() ? readdirSync(workspace).sort() : undefined,
        };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const manifest = join(resolve("."), "config", "app-manifest.json");
  const manifestStat = statSync(manifest);
  return {
    workspace: workspaceState,
    manifest: { bytes: readFileSync(manifest).toString("base64"), mtimeMs: manifestStat.mtimeMs },
  };
}

class FakeDriver implements QualificationDriver {
  readonly model = "qualification-fake:1b";
  cleanupCalls = 0;
  private verified = false;
  private restarted = false;
  private certCalls = 0;

  constructor(
    private readonly failAt?: QualificationStageName | "cleanup",
    private readonly hangAt?: QualificationStageName | "cleanup",
  ) {}

  forbiddenRequests(): number { return 0; }

  async start(signal: AbortSignal): Promise<void> { await this.gate("isolated_boot", signal); }

  async status(signal: AbortSignal): Promise<RuntimeStatus> {
    await this.gate(!this.verified
      ? "passive_pre_certification"
      : this.restarted ? "restart_restore" : "status_reads", signal);
    return {
      found: true,
      verified: this.verified,
      runtimeId: "ollama@127.0.0.1:1",
      digest: "sha256:test",
      certificationCalls: this.certCalls,
    };
  }

  async certify(_runtimeId: string, signal: AbortSignal): Promise<CertificationResult> {
    await this.gate("operator_certification", signal);
    this.verified = true;
    this.certCalls = 5;
    return {
      ok: true,
      operatorGuarded: true,
      passedCount: 5,
      scenarioCount: 5,
      callCount: 5,
      scenarioIds: SCENARIOS,
    };
  }

  async chat(kind: "baseline" | "workspace-read" | "history" | "continuity", signal: AbortSignal): Promise<ChatResult> {
    if (kind === "baseline") await this.gate("chat_sse", signal);
    if (kind === "workspace-read") await this.gate("workspace_read", signal);
    if (kind === "continuity") await this.gate("continuity", signal);
    return {
      done: true,
      hasText: true,
      errorEvents: 0,
      safeReadLifecycle: kind === "workspace-read",
      forbiddenControlEvents: 0,
      readNonceSeen: kind === "workspace-read",
      continuityMarkerSeen: kind === "continuity",
    };
  }

  async navigate(scenario: FileNavigationScenarioId, signal: AbortSignal): Promise<FileNavigationResult> {
    await this.gate("file_navigation", signal);
    return {
      done: true, errorEvents: 0, finalText: NAVIGATION_ANSWERS[scenario], actions: 2, failedActions: 0, capped: false,
    };
  }

  async compact(signal: AbortSignal): Promise<CompactionResult> {
    await this.gate("compaction", signal);
    return {
      ok: true,
      backgroundRequests: 1,
      persistedMessageCount: 12,
      persistedSummary: true,
      coversOlderMessages: true,
      keepsEveryMessage: true,
      summaryContainsMarker: true,
    };
  }

  async persistedSummary(_signal: AbortSignal): Promise<{ persisted: boolean; containsMarker: boolean }> {
    return { persisted: true, containsMarker: true };
  }

  async restart(signal: AbortSignal): Promise<void> {
    await this.gate("restart_restore", signal);
    this.restarted = true;
  }

  async cleanup(signal: AbortSignal): Promise<void> {
    this.cleanupCalls += 1;
    if (this.hangAt === "cleanup") await this.waitForAbort(signal);
    if (this.failAt === "cleanup") throw new Error("sensitive cleanup detail");
  }

  private async gate(stage: QualificationStageName, signal: AbortSignal): Promise<void> {
    if (this.hangAt === stage) await this.waitForAbort(signal);
    if (this.failAt === stage) throw new Error("sensitive stage detail");
  }

  private waitForAbort(signal: AbortSignal): Promise<void> {
    return new Promise((_, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
}

class ObservedRealDriver extends RealQualificationDriver {
  lastChat: ChatResult | null = null;
  lastCompaction: CompactionResult | null = null;
  workspaceEvents: Array<Record<string, unknown>> = [];

  protected override observeChatEvents(kind: "baseline" | "workspace-read" | "history" | "continuity", events: Array<Record<string, unknown>>): void {
    if (kind === "workspace-read") this.workspaceEvents = events;
  }

  override async chat(kind: "baseline" | "workspace-read" | "history" | "continuity", signal: AbortSignal): Promise<ChatResult> {
    this.lastChat = await super.chat(kind, signal);
    return this.lastChat;
  }

  override async compact(signal: AbortSignal): Promise<CompactionResult> {
    this.lastCompaction = await super.compact(signal);
    return this.lastCompaction;
  }
}

describe("local model qualification workflow", () => {
  it("requires the explicit real-runtime gate, endpoint, and installed model tag", () => {
    expect(() => readQualificationConfig({})).toThrow(/required/);
    expect(() => readQualificationConfig({
      LAX_REAL_LOCAL_MODEL: "1",
      LAX_REAL_LOCAL_ENDPOINT: "http://127.0.0.1:11434",
    })).toThrow(/required/);
    expect(readQualificationConfig({
      LAX_REAL_LOCAL_MODEL: "1",
      LAX_REAL_LOCAL_ENDPOINT: "http://127.0.0.1:11434",
      LAX_REAL_LOCAL_MODEL_TAG: "already-installed:1b",
    })).toEqual({ endpoint: "http://127.0.0.1:11434", model: "already-installed:1b" });
    expect(() => readQualificationConfig({
      LAX_REAL_LOCAL_MODEL: "1",
      LAX_REAL_LOCAL_ENDPOINT: "https://example.com",
      LAX_REAL_LOCAL_MODEL_TAG: "already-installed:1b",
    })).toThrow(/loopback/);
    expect(() => new RealQualificationDriver("https://example.com", "model")).toThrow(/loopback/);
  });

  it("returns exit 2 and usage without the explicit opt-in", async () => {
    const messages: string[] = [];
    const code = await runQualificationCli({}, {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
    });
    expect(code).toBe(2);
    expect(messages.join("\n")).toMatch(/LAX_REAL_LOCAL_MODEL=1/);
    expect(messages.join("\n")).not.toMatch(/token|reply|sessionId|authorization/i);
  });

  it("sanitizes isolated-runner initialization failures", async () => {
    const messages: string[] = [];
    const code = await runQualificationCli({
      LAX_REAL_LOCAL_MODEL: "1",
      LAX_REAL_LOCAL_ENDPOINT: "http://127.0.0.1:11434",
      LAX_REAL_LOCAL_MODEL_TAG: "already-installed:1b",
    }, {
      log: (message) => messages.push(message),
      error: (message) => messages.push(message),
    }, { createDriver: () => { throw new Error("sensitive initialization detail"); } });
    expect(code).toBe(1);
    expect(messages.join("\n")).not.toContain("sensitive initialization detail");
  });

  it("does not inherit preload, desktop, or proxy environment into the product child", () => {
    const env = qualificationChildEnv({
      PATH: "safe-path",
      SystemRoot: "safe-root",
      NODE_OPTIONS: "--import=host-preload",
      NODE_PATH: "host-modules",
      HTTP_PROXY: "http://proxy.invalid",
      HTTPS_PROXY: "http://proxy.invalid",
      ALL_PROXY: "socks://proxy.invalid",
      ELECTRON_RUN_AS_NODE: "1",
    }, { LAX_DATA_DIR: "owned-data" });
    expect(env).toEqual({ PATH: "safe-path", SystemRoot: "safe-root", LAX_DATA_DIR: "owned-data" });
  });

  it("runs every stage and emits only fixed sanitized fields", async () => {
    const driver = new FakeDriver();
    const scorecard = sanitizedScorecard(await runQualification(driver));
    expect(scorecard.ok).toBe(true);
    expect(scorecard.stages.map((stage) => stage.name)).toEqual(STAGES);
    expect(scorecard.model).toEqual({ tag: "qualification-fake:1b", digest: "sha256:test" });
    expect(JSON.stringify(scorecard)).not.toMatch(/sensitive|prompt|content|authorization|response|sessionId/i);
    expect(driver.cleanupCalls).toBe(1);
  });

  it.each(STAGES)("fails closed at %s and still cleans owned state", async (stage) => {
    const surface = repoSurface();
    const driver = new FakeDriver(stage);
    const scorecard = await runQualification(driver);
    expect(scorecard.ok).toBe(false);
    expect(scorecard.stages.at(-1)).toMatchObject({ name: stage, ok: false, failure: "failed" });
    expect(JSON.stringify(scorecard)).not.toContain("sensitive stage detail");
    expect(driver.cleanupCalls).toBe(1);
    expect(repoSurface()).toEqual(surface);
  });

  it.each(STAGES)("times out at %s and still cleans owned state", async (stage) => {
    const surface = repoSurface();
    const driver = new FakeDriver(undefined, stage);
    const scorecard = await runQualification(driver, { stageTimeoutMs: 5 });
    expect(scorecard.ok).toBe(false);
    expect(scorecard.stages.at(-1)).toMatchObject({ name: stage, ok: false, failure: "timeout" });
    expect(driver.cleanupCalls).toBe(1);
    expect(repoSurface()).toEqual(surface);
  });

  it("aborts an in-flight stage and still cleans owned state", async () => {
    const surface = repoSurface();
    const controller = new AbortController();
    const driver = new FakeDriver(undefined, "isolated_boot");
    setTimeout(() => controller.abort(), 5);
    const scorecard = await runQualification(driver, { signal: controller.signal, stageTimeoutMs: 1_000 });
    expect(scorecard.stages[0]).toMatchObject({ failure: "aborted" });
    expect(driver.cleanupCalls).toBe(1);
    expect(repoSurface()).toEqual(surface);
  });

  it("does not report success when cleanup fails or times out", async () => {
    const failed = await runQualification(new FakeDriver("cleanup"));
    const timedOut = await runQualification(new FakeDriver(undefined, "cleanup"), { cleanupTimeoutMs: 5 });
    expect(failed.cleanup.ok).toBe(false);
    expect(timedOut.cleanup.ok).toBe(false);
    expect(failed.ok).toBe(false);
    expect(timedOut.ok).toBe(false);
  });

  it("does not fabricate summary, restored-history, or read-result evidence", async () => {
    const service = new FakeOllamaQualificationService();
    const endpoint = await service.start();
    try {
      const summary = await fetch(`${endpoint}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Conversation segment to summarize without the cause" }),
      });
      expect(JSON.stringify(await summary.json())).not.toContain("LAX_QUALIFICATION_CONTINUITY_7F31");

      const continuity = await fetch(`${endpoint}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stream: true,
          messages: [{ role: "user", content: "From the earlier compacted context, reply with LAX_QUALIFICATION_CONTINUITY_7F31." }],
        }),
      });
      expect(await continuity.text()).not.toContain("LAX_QUALIFICATION_CONTINUITY_7F31");

      const workspace = await fetch(`${endpoint}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stream: true,
          messages: [
            { role: "user", content: "Use the read tool on workspace/qualification-note.txt, then say LAX_QUALIFICATION_READ_8C42." },
            { role: "tool", content: "read completed without the requested file content" },
          ],
        }),
      });
      expect(await workspace.text()).not.toContain("LAX_QUALIFICATION_READ_8C42");
    } finally {
      await service.close();
    }
  });

  it("speaks native /api/chat NDJSON the way the product's Ollama transport reads it", async () => {
    const { OllamaNativeAdapter } = await import("../src/providers/adapters/ollama-native.js");
    const service = new FakeOllamaQualificationService();
    const endpoint = await service.start();
    try {
      const drain = async (messages: unknown[]) => {
        const chunks: Array<{ type: string; [k: string]: unknown }> = [];
        for await (const chunk of new OllamaNativeAdapter().stream({
          apiKey: "ollama", model: service.model, baseURL: `${endpoint}/v1`, systemPrompt: "s",
          messages: messages as never, tools: [{ name: "read", description: "r", parameters: { type: "object" } }],
        })) chunks.push(chunk as never);
        return chunks;
      };
      const ask = { role: "user", content: "Use the read tool on workspace/qualification-note.txt, then say LAX_QUALIFICATION_READ_8C42." };
      const first = await drain([ask]);
      const call = first.find((c) => c.type === "tool_call") as { id: string; name: string; arguments: string };
      expect(call).toMatchObject({ name: "read" });
      expect(JSON.parse(call.arguments)).toEqual({ path: "workspace/qualification-note.txt" });
      expect(call.id).toMatch(/^call_[0-9a-f]+$/); // the fake sends no id, like older runtimes
      expect(first.at(-1)).toMatchObject({ type: "done", stopReason: "tool_calls" });

      const second = await drain([
        ask,
        { role: "assistant", content: "", tool_calls: [{ id: call.id, type: "function", function: { name: "read", arguments: call.arguments } }] },
        { role: "tool", tool_call_id: call.id, content: "LAX_QUALIFICATION_READ_8C42" },
      ]);
      expect(second.filter((c) => c.type === "text").map((c) => c.delta).join("")).toBe("LAX_QUALIFICATION_READ_8C42");
      expect(service.counts).toMatchObject({ chat: 2, completion: 0, forbidden: 0 });
      expect(service.chatNumCtx).toEqual([undefined, undefined]); // the fake is never sized: no model_info
    } finally {
      await service.close();
    }
  });

  it("qualifies the actual product routes against a deterministic fake Ollama service", async () => {
    const surface = repoSurface();
    const service = new FakeOllamaQualificationService();
    const endpoint = await service.start();
    let ownedRoot = "";
    try {
      const driver = new ObservedRealDriver(endpoint, service.model, resolve("."), {
        onOwnedRoot: (path) => { ownedRoot = path; },
      });
      const scorecard = await runQualification(driver, { stageTimeoutMs: 90_000, cleanupTimeoutMs: 15_000 });
      expect(scorecard.ok, JSON.stringify({
        scorecard, lastChat: driver.lastChat, lastCompaction: driver.lastCompaction, counts: service.counts,
      })).toBe(true);
      expect(scorecard.stages.map((stage) => stage.name)).toEqual(STAGES);
      expect(scorecard.model.tag).toBe(service.model);
      expect(scorecard.cleanup.ok).toBe(true);
      // The meter reports before the turn and again after each committed round
      // whose usage the runtime reported (native /api/chat does), so its
      // updates interleave; the turn's own events keep their order.
      const types = driver.workspaceEvents.map((event) => event.type);
      expect(types[0], JSON.stringify(driver.workspaceEvents)).toBe("context_status");
      expect(types.filter((t) => t !== "context_status"), JSON.stringify(driver.workspaceEvents)).toEqual([
        "turn_provider", "chat_op_started", "tool_start", "tool_end", "stream", "done",
      ]);
      expect(existsSync(ownedRoot)).toBe(false);
      expect(service.counts.forbidden).toBe(0);
      expect(repoSurface()).toEqual(surface);
    } finally {
      await service.close();
    }
  }, 180_000);
});
