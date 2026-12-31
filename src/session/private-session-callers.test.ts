// Every file that makes a single model call of its own (a classifier, a
// summary, a dispatch), and how that call runs as its chat's work when the
// chat is private (session/private-session.ts). A new caller fails here until
// it is listed: say which door it is reached through, or why no chat's words
// are in it. The doors open the scope themselves, so what is behind one needs
// nothing of its own.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Where a chat's work starts. Each opens the scope for the session it is given. */
const DOORS = {
  turn: "src/routes/chat/run-chat-turn.ts",
  op: "src/canonical-loop/scheduler.ts",
  workerOp: "src/canonical-loop/execution-worker-runtime.ts",
  toolCall: "src/tool-execution/execute-tool.ts",
  requestPreparation: "src/agent-request/prepare-request.ts",
  endOfTurn: "src/memory/manager.ts",
  summary: "src/context-manager/compaction.ts",
  title: "src/session/chat-title.ts",
  voiceCall: "src/voice/audio-ws.ts",
  spokenTurn: "src/server/voice-ws.ts",
  spokenLine: "src/voice/proactive-registry.ts",
  cameraWatch: "src/voice/voice-session/turn-runner.ts",
  agentRun: "src/agents/runtime.ts",
  build: "src/auto-build/orchestrator/manager.ts",
  consolidation: "src/memory/extract.ts",
  profileWrite: "src/memory/end-of-turn-write.ts",
} as const;

type Door = keyof typeof DOORS;
type How = { doors: Door[] } | { noChat: string } | { plumbing: string };

const through = (...doors: Door[]): How => ({ doors });

const CALLERS: Record<string, How> = {
  "src/agency/merge-review.ts": through("agentRun"),
  "src/agents/personal-capability-suggest.ts": { noChat: "reads the job description typed in the agent form, or runs inside agent_new's tool call" },
  "src/auto-build/advisor/index.ts": through("build", "toolCall"),
  "src/auto-build/build-models.ts": through("build", "toolCall"),
  "src/auto-build/chunk-review/gate-additive-diff.ts": through("build"),
  "src/auto-build/chunk-review/judgment-hook.ts": through("build"),
  "src/auto-build/scenario-scorer/judge.ts": through("build", "toolCall"),
  "src/auto-build/scenario-scorer/step-planner.ts": through("build", "toolCall"),
  "src/canonical-loop/instruction-ledger/extract.ts": through("op", "workerOp"),
  "src/canonical-loop/turn-loop/compact-history.ts": through("op", "workerOp", "summary"),
  "src/classifiers/app-tier-classify.ts": through("toolCall"),
  "src/classifiers/classify-conveniences.ts": { plumbing: "shapes of classifyWithLLM" },
  "src/classifiers/classify-with-llm-dispatch.ts": { plumbing: "classifyWithLLM's provider calls" },
  "src/classifiers/classify-with-llm.ts": { plumbing: "classifyWithLLM itself" },
  "src/classifiers/contradiction-confirm.ts": through("endOfTurn", "toolCall"),
  "src/classifiers/done-claim-audit.ts": through("op", "workerOp"),
  "src/classifiers/followup-classify.ts": through("requestPreparation"),
  "src/classifiers/identity-extract.ts": through("endOfTurn"),
  "src/classifiers/oracle-probe-gen.ts": through("op", "workerOp"),
  "src/classifiers/owner-now-says.ts": through("endOfTurn", "toolCall"),
  "src/classifiers/plan-extract.ts": through("endOfTurn"),
  "src/classifiers/regression-audit.ts": through("op", "workerOp", "agentRun"),
  "src/classifiers/same-email-again.ts": through("toolCall"),
  "src/classifiers/schema-output.ts": { plumbing: "classifyWithLLM with a schema" },
  "src/classifiers/test-deletion-classify.ts": through("op", "workerOp"),
  "src/classifiers/topical-relevance.ts": through("requestPreparation"),
  "src/classifiers/verify-by-refutation.ts": through("toolCall"),
  "src/cognition/correction-learning.ts": through("requestPreparation"),
  "src/context-manager/checkpoint-history.ts": through("requestPreparation", "summary"),
  "src/context-manager/compaction.ts": through("summary"),
  "src/context-manager/index.ts": { plumbing: "re-exports the summary" },
  "src/cron/schedule-nl.ts": { noChat: "reads the schedule typed in a job's form" },
  "src/memory/curate-classifier.ts": through("requestPreparation"),
  "src/memory/end-of-turn-write.ts": through("profileWrite"),
  "src/memory/extract.ts": through("consolidation"),
  "src/memory/hyde.ts": through("requestPreparation", "toolCall"),
  "src/memory/personality-confirmed.ts": through("endOfTurn", "profileWrite", "toolCall"),
  "src/memory/reranker.ts": through("requestPreparation", "toolCall"),
  "src/memory/resolver.ts": through("consolidation", "toolCall"),
  "src/orchestrator/confirm-gate.ts": through("requestPreparation"),
  "src/protocols/curator/llm-judgment.ts": { noChat: "reads the saved protocols in the background" },
  "src/routes/chat/continue-in-new-chat-route.ts": through("summary"),
  "src/routes/chat/eval-compact-route.ts": { noChat: "summarizes a transcript an eval supplies" },
  "src/routing/llm-classifier.ts": through("turn"),
  "src/self-edit/intent-gate.ts": through("toolCall"),
  "src/session/chat-title.ts": through("title"),
  "src/tools/app-tools/vision-verify.ts": through("toolCall"),
  "src/voice/voice-session/camera-watch-check.ts": through("cameraWatch"),
};

/** An import, static or on use, of a module that makes a single model call. */
const SEAM = String.raw`"[^"]*\/(?:llm-dispatch|classify-with-llm|classify-with-llm-dispatch|classify-conveniences|schema-output|compaction)\.js"`;
const USES_SEAM = new RegExp(String.raw`(?:^|\n)\s*(?:import|export)\s(?!type\b)[^;]*?\sfrom\s*${SEAM}|import\(${SEAM}\)`);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith(".ts") && !/\.(test|test-helper|d)\.ts$/.test(e.name) ? [path] : [];
  });
}

const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

describe("private chat: whose work every single model call is", () => {
  it("each caller is listed with the door it is behind, or why it reads no chat", () => {
    const callers = sources("src").filter((f) => USES_SEAM.test(read(f))).sort();
    expect(callers).toEqual(Object.keys(CALLERS).sort());
  });

  it("each door opens the scope itself", () => {
    for (const file of Object.values(DOORS)) expect(read(file), file).toMatch(/\brunForSession\(/);
  });
});
