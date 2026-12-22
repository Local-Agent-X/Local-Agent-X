import { describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../types.js";
import type { AppBuildContinuationResolution } from "../../auto-build/workflow-resolver.js";
import {
  applyProductBuildToolRoute,
  isProductBuildContinuationRequest,
  resolveProductBuildContinuationTurn,
} from "./product-build-routing.js";
import { selectTools } from "./tool-selection.js";
import { SLASH_COMMAND_MARKER } from "../../slash-commands.js";
import { leadPacket } from "../../auto-build/advisor/lead-decisions.js";

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    parameters: { type: "object", properties: {} },
    audiences: ["main-chat"],
    execute: async () => ({ content: "" }),
  };
}

const allTools = [
  "read", "write", "bash", "tool_search", "agent_spawn", "self_edit",
  "build_app", "start_app_build", "holdout_write", "holdout_seal", "holdout_judge", "run_build_plan",
  "build_plan_status", "build_plan_resume",
].map(tool);

function resolved(
  action: "conversation" | "run_build_plan" | "build_plan_status" | "build_plan_resume",
  phase: "planning" | "finalized" | "running" | "halted" | "complete" = "running",
): Extract<AppBuildContinuationResolution, { kind: "resolved" }> {
  return {
    kind: "resolved",
    action,
    adopted: false,
    candidate: {
      action,
      phase,
      projectDir: "C:\\apps\\crm",
      opId: "op-1",
      sessionIds: ["session-1"],
      resumable: action === "build_plan_resume",
      adoptable: false,
      reason: `state is ${phase}`,
    },
  };
}

function selection(overrides: Partial<Parameters<typeof selectTools>[0]> = {}) {
  return selectTools({
    message: "Build a production CRM with accounts and persistent customer data",
    sessionId: "session-1",
    channel: "web",
    allAgentTools: allTools,
    bridgeTools: [],
    resolvedProvider: "openai",
    resolvedModel: "gpt-5",
    ...overrides,
  });
}

describe("Product Build continuation trigger", () => {
  it.each([
    "continue the build",
    "resume my app build",
    "continue the new build",
    "what is the build status",
    "show progress on the product build",
  ])("recognizes %s", message => {
    expect(isProductBuildContinuationRequest(message)).toBe(true);
  });

  it.each([
    "how are you?",
    "tell me a joke while the build runs",
    "build another app",
    "continue building another app",
    "continue by building a totally different app",
    "continue by building a totally new app",
    "resume with a separate customer portal project",
    "make a new product",
  ])("does not hijack %s", message => {
    expect(isProductBuildContinuationRequest(message)).toBe(false);
  });
});

describe("explicit route tool mapping", () => {
  it("removes sibling build tools and re-adds only the exact target", () => {
    const turn = resolveProductBuildContinuationTurn(
      "continue the build",
      "session-1",
      () => resolved("build_plan_resume", "halted"),
    );
    const names = applyProductBuildToolRoute(allTools, allTools, turn).map(item => item.name);
    expect(names).toContain("build_plan_resume");
    expect(names).not.toContain("build_app");
    expect(names).not.toContain("start_app_build");
    expect(names).not.toContain("run_build_plan");
  });
});

describe("durable continuation action mapping", () => {
  it.each([
    ["run_build_plan", "finalized"],
    ["build_plan_status", "running"],
    ["build_plan_resume", "halted"],
  ] as const)("maps %s state to its exact tool", (action, phase) => {
    const turn = resolveProductBuildContinuationTurn(
      "continue the build",
      "session-1",
      () => resolved(action, phase),
    );
    expect(turn).toMatchObject({ kind: "continuation", action, targetTool: action });
    expect(turn?.directive).toContain(`action=${action}`);
    expect(turn?.directive).toContain('project_dir="C:/apps/crm"');
  });

  it.each(["planning", "complete"] as const)("keeps %s state conversational", phase => {
    const turn = resolveProductBuildContinuationTurn(
      "continue the product build",
      "session-1",
      () => resolved("conversation", phase),
    );
    expect(turn).toMatchObject({ kind: "continuation", action: "conversation" });
    expect(turn?.targetTool).toBeUndefined();
    expect(turn?.directive).toContain("Do not call build_app");
  });
});

describe("canonical tool selection routing", () => {
  it("forces /greenfield into Product Build and structurally removes Quick Build", async () => {
    const result = await selection({
      message: `${SLASH_COMMAND_MARKER} \`/greenfield\`. The user's argument: Build me a CRM`,
    });
    const names = result.tools.map(item => item.name);
    expect(result.forcedToolName).toBe("start_app_build");
    expect(names).toContain("start_app_build");
    expect(names).not.toContain("build_app");
  });

  it("keeps later /greenfield turns on the build's own tools, and leaves it the tools to write its spec", async () => {
    const result = await selection({
      message: "Everything is locked in",
      priorMethodology: true,
    });
    const names = result.tools.map(item => item.name);
    expect(result.forcedToolName).toBeUndefined();
    for (const name of ["holdout_write", "holdout_seal", "run_build_plan", "holdout_judge", "write"]) expect(names).toContain(name);
    expect(names).not.toContain("build_app");
    expect(result.productBuildTurn?.directive).toContain("run_build_plan");
  });

  it("does not treat another slash command as a build", async () => {
    const result = await selection({
      message: `${SLASH_COMMAND_MARKER} \`/senior-engineer\`. The user's argument: fix the login bug`,
    });
    expect(result.productBuildTurn).toBeNull();
    expect(result.forcedToolName).toBeUndefined();
    expect(result.tools.map(item => item.name)).toContain("write");
  });

  // op-outcomes 2026-09-15: build-shaped wording used to be classified as a
  // build request, which pinned build_app and sent a local model into a
  // 30-minute app build for "And cleanup/logs/build-4.log?".
  it.each([
    "And cleanup/logs/build-4.log?",
    "add a formatPrice function to the pricing app",
    "Build a production CRM with accounts and persistent customer data",
  ])("build-shaped wording without an explicit route never routes tools: %s", async message => {
    const result = await selection({ message });
    const names = result.tools.map(item => item.name);
    expect(result.productBuildTurn).toBeNull();
    expect(result.forcedToolName).toBeUndefined();
    expect(names).toContain("read");
    expect(names).toContain("write");
  });

  // Matched from wording, so it informs and never pins: a Nutrishop question
  // naming "Scan Progress" and "the app" pinned build_plan_resume, and with
  // thinking on, Anthropic refused the forced tool outright (2026-10-23).
  it("resolves a continuation request, offers status, and pins no tool", async () => {
    const result = await selection({
      message: "what is the build status",
      continuationResolver: () => resolved("build_plan_status"),
    });
    expect(result.forcedToolName).toBeUndefined();
    expect(result.productBuildTurn?.directive).toContain("first decide whether the user is actually asking");
    expect(result.tools.map(item => item.name)).toContain("build_plan_status");
    expect(result.tools.map(item => item.name)).not.toContain("build_app");
    expect(result.productBuildTurn?.directive).toContain('project_dir="C:/apps/crm"');
  });

  it("keeps unrelated chat and another-app requests away from the resolver", async () => {
    const resolver = vi.fn(() => resolved("build_plan_status"));
    await selection({
      message: "build another app",
      continuationResolver: resolver,
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  it("asks one project question for ambiguous continuation and never guesses", async () => {
    const result = await selection({
      message: "continue the build",
      continuationResolver: () => ({
        kind: "ambiguous",
        action: null,
        candidates: [
          resolved("build_plan_resume", "halted").candidate,
          { ...resolved("run_build_plan", "finalized").candidate, projectDir: "C:\\apps\\billing" },
        ],
      }),
    });
    expect(result.forcedToolName).toBeUndefined();
    expect(result.productBuildTurn?.directive.match(/\?/g)).toHaveLength(1);
    expect(result.tools.map(item => item.name)).not.toContain("build_app");
  });
});

// 2026-12-22: a space game's brief said "Progress saves automatically". That
// matched "progress" + "build", three old builds of other chats were on
// record, and the lead's first request went out without write, edit or bash,
// on Grok and on Claude alike. The wording is a guess at what is asked, and
// another chat's build a guess at whose is meant, so neither takes a tool.
// What does is a fact: this session's own build, running in the background.
describe("a continuation matched from wording takes tools only on what is known of the build", () => {
  const brief = "Build a realistic 3D space exploration game for my son. Progress saves automatically and is still there after a restart.";
  const others = (...dirs: string[]): AppBuildContinuationResolution => ({
    kind: "ambiguous",
    action: null,
    candidates: dirs.map(projectDir => ({ ...resolved("build_plan_resume", "halted").candidate, projectDir, sessionIds: ["another-chat"], adoptable: true })),
  });
  const running = (): AppBuildContinuationResolution => {
    const own = resolved("build_plan_status", "running");
    return { ...own, candidate: { ...own.candidate, live: true } };
  };

  it("the brief reads as a continuation, which is why the facts decide", () => {
    expect(isProductBuildContinuationRequest(brief)).toBe(true);
  });

  it.each([["a chat", undefined], ["a code session", "code"]] as const)("other chats' builds leave %s every tool it had, with the question as advice", async (_label, mode) => {
    const plain = await selection({ message: "hello", mode });
    const result = await selection({ message: brief, mode, continuationResolver: () => others("C:\\apps\\shop", "C:\\apps\\habits", "C:\\apps\\workout") });
    const names = result.tools.map(item => item.name);
    expect(result.productBuildTurn).toMatchObject({ kind: "ambiguous" });
    expect(result.productBuildTurn?.ownBuild).toBeUndefined();
    for (const held of plain.tools.map(item => item.name)) expect(names).toContain(held);
    expect(names).toContain("write");
    expect(names).toContain("bash");
    expect(result.productBuildTurn?.directive).toContain("first decide whether the user is actually asking");
  });

  it("one build of another chat is offered its tool, and nothing is taken", async () => {
    const adopted: AppBuildContinuationResolution = { ...resolved("build_plan_resume", "halted"), adopted: true };
    const names = (await selection({ message: brief, continuationResolver: () => adopted })).tools.map(item => item.name);
    for (const name of ["write", "bash", "build_app", "build_plan_resume"]) expect(names).toContain(name);
  });

  it("this session's own build that is not running keeps the tools to do what was asked; only its sibling build tools go", async () => {
    const result = await selection({ message: brief, continuationResolver: () => resolved("build_plan_resume", "halted") });
    const names = result.tools.map(item => item.name);
    expect(result.productBuildTurn).toMatchObject({ ownBuild: true });
    expect(result.productBuildTurn?.runningNow).toBeUndefined();
    for (const name of ["write", "bash", "build_plan_resume"]) expect(names).toContain(name);
    expect(names).not.toContain("build_app");
  });

  it("this session's own build running in the background is not also built inline", async () => {
    const result = await selection({ message: "what is the build status", continuationResolver: running });
    const names = result.tools.map(item => item.name);
    expect(result.productBuildTurn).toMatchObject({ ownBuild: true, runningNow: true });
    for (const name of ["write", "bash", "self_edit"]) expect(names).not.toContain(name);
    for (const name of ["read", "build_plan_status"]) expect(names).toContain(name);
  });

  it("a build persisted as running, with nothing running, is not a running build", async () => {
    const names = (await selection({ message: "what is the build status", continuationResolver: () => resolved("build_plan_status", "running") })).tools.map(item => item.name);
    expect(names).toContain("write");
  });
});

// label-check-grok, 2026-11-26: the packet that asks the build's lead for a
// decision says "build" and lists "continue" among its answers, so it read as
// the user asking to continue their build. With the build running, the turn
// was directed to call build_plan_status, and the lead called it six to
// fourteen times per decision and never decided.
describe("a message the app sent is not the user asking about their build", () => {
  const running = () => resolved("build_plan_status", "running");
  const chunkPacket = leadPacket("bd-1a2b3c4d", {
    chunk: { number: 4, title: "Firebase AI Logic adapter", slice: "s", doneWhen: "the adapter passes its fixtures", scenarios: "6, 9" },
    totalChunks: 8, round: 1, finding: "The skeptic broke it: the status of the app build is not shown.", workerReport: "status: done",
    earlier: [], repeated: false, maxRounds: 8,
  }, true);

  it("the lead's decision packet gets no build directive, whatever it says and whatever the build is doing", () => {
    expect(isProductBuildContinuationRequest(chunkPacket)).toBe(true);
    expect(resolveProductBuildContinuationTurn(chunkPacket, "session-1", running)).toBeNull();
  });

  it("nor does any other message the app sends a chat", () => {
    const report = ["(Sent by the app, not typed by the user: background work you started has ended.)", "The app build finished: continue from its status."].join("\n");
    expect(isProductBuildContinuationRequest(report)).toBe(true);
    expect(resolveProductBuildContinuationTurn(report, "session-1", running)).toBeNull();
  });

  it("the user asking the same thing still gets the directive", () => {
    expect(resolveProductBuildContinuationTurn("what's the status of my build", "session-1", running))
      .toMatchObject({ kind: "continuation", targetTool: "build_plan_status" });
  });
});
