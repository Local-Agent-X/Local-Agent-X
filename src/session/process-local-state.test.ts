// Per-session state the server holds only in memory keeps a run out of the
// worker process, where the store would read as empty (process-local-state.ts).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { processLocalStateOf } from "./process-local-state.js";
import { recordSensitiveRead, clearSessionTaint } from "../data-lineage/index.js";
import { recordExternalIngestion, clearExternalIngestion } from "../data-lineage/external.js";
import { setSessionProfile, clearSessionProfile } from "../autonomy/profile-store.js";
import { registerSessionOwner, clearSessionOwner } from "../browser/session-owner-registry.js";
import { registerAutopilotSession, unregisterAutopilotSession } from "../autopilot/registry.js";
import { markDryRunSession, unmarkDryRunSession } from "../tool-execution/resolve-tool.js";
import { setSessionProject } from "./project.js";
import { setSessionImageEngine, clearSessionImageEngine } from "../tools/image-tools/image-engine.js";
import { noteMessageSurface, startTurnSurface, resetTurnSurfaces } from "../drive-mode/turn-surface.js";

describe("each store says when it holds state for a session", () => {
  const cases: Array<[string, (s: string) => void, (s: string) => void]> = [
    ["taint", (s) => recordSensitiveRead(s, "secret", "API_KEY"), clearSessionTaint],
    ["external ingestion", (s) => recordExternalIngestion(s, "a page"), clearExternalIngestion],
    ["autonomy profile", (s) => setSessionProfile(s, "Autonomous"), clearSessionProfile],
    ["browser profile", (s) => registerSessionOwner(s, { browserProfile: { kind: "agent", agentId: "a1" } }), clearSessionOwner],
    ["autopilot run", (s) => registerAutopilotSession(s, "op_1", "C:/wt", 3), unregisterAutopilotSession],
    ["dry run", markDryRunSession, unmarkDryRunSession],
    ["session project", (s) => setSessionProject(s, "proj-1"), (s) => setSessionProject(s, null)],
    ["image engine", (s) => setSessionImageEngine(s, "openai" as never), clearSessionImageEngine],
  ];
  for (const [name, set, clear] of cases) {
    it(name, () => {
      const sessionId = `sess-${name.replace(/\W/g, "-")}`;
      expect(processLocalStateOf(sessionId)).not.toContain(name);
      set(sessionId);
      expect(processLocalStateOf(sessionId)).toContain(name);
      clear(sessionId);
      expect(processLocalStateOf(sessionId)).not.toContain(name);
    });
  }

  it("drive turn typed in the window", () => {
    const name = "drive turn typed in the window";
    expect(processLocalStateOf("drive-1")).not.toContain(name);
    noteMessageSurface("drive-1", "drive-orb");
    startTurnSurface("drive-1");
    expect(processLocalStateOf("drive-1")).not.toContain(name);
    noteMessageSurface("drive-1", undefined);
    startTurnSurface("drive-1");
    expect(processLocalStateOf("drive-1")).toContain(name);
    resetTurnSurfaces();
    expect(processLocalStateOf("drive-1")).not.toContain(name);
  });

  it("drive turn in an ordinary chat", () => {
    const name = "drive turn in an ordinary chat";
    noteMessageSurface("chat-1", "drive-orb");
    const end = startTurnSurface("chat-1");
    expect(processLocalStateOf("chat-1")).toContain(name);
    end();
    expect(processLocalStateOf("chat-1")).not.toContain(name);
  });

  it("a browser owner record with no profile of its own holds nothing", () => {
    registerSessionOwner("sess-owner-only", { agentId: "a1" });
    expect(processLocalStateOf("sess-owner-only")).not.toContain("browser profile");
    clearSessionOwner("sess-owner-only");
  });
});

// Every module holding state per session in a module-level map, beside an
// exported function over a session id, either declares it or says here why
// the worker process does not need it. A new store fails until it does one.
const NOT_PROCESS_LOCAL: Record<string, string> = {
  "src/agency/orchestrator-wake.ts": "wakes the orchestrator chat, from this server",
  "src/agency/other-agents-block.ts": "read when a chat turn's prompt is built; chat turns never run in the worker process",
  "src/agency/work-claims.ts": "claims are on disk (coordination/holders); the map only caches a session's op",
  "src/agent-request/prepare-request/session-owed-tools.ts": "read when a chat turn is prepared",
  "src/agent-request/prepare-request/session-tool-memory.ts": "read when a chat turn is prepared",
  "src/agents/invoke.ts": "transcripts of runs this server drives, read by this server",
  "src/agents/personal-asks.ts": "asks to personal agents, routed by this server",
  "src/browser/off-screen-sessions.ts": "which views the desktop pane shows, kept where the pane is",
  "src/canonical-loop/session-baseline.ts": "token accounting, observed by whichever process runs the adapter",
  "src/canonical-loop/session-context-reading.ts": "what the context gauge shows, read by a route on this server; a chat's turns run here",
  "src/chat-ws/broadcast.ts": "delivery to tabs, on this server",
  "src/chat-ws/received-messages.ts": "messages this server received and has not run or saved yet",
  "src/chat-ws/session-event-observers.ts": "delivery to observers, on this server",
  "src/context/session-prompt-pins.ts": "a chat turn's prompt, and kept on disk",
  "src/memory/curate-nudge.ts": "a chat turn's nudge",
  "src/net/egress-proxy-session.ts": "tickets are issued during the run by the process that runs the shell, whose own proxy reads them",
  "src/ops/idle-nudge.ts": "a chat's notify mark, on this server",
  "src/ops/session-bridge.ts": "injected senders, set in each process (the worker sets its relay writer)",
  "src/orchestrator/state.ts": "the orchestrator's cadence, on this server",
  "src/server/background-jobs/skill-review-queue.ts": "a background queue this server drains",
  "src/threat/canaries.ts": "the run's threat engine re-registers them in the worker from the snapshot its record carries",
  "src/tools/process-ledger.ts": "keyed by a background command's id, not a chat's; its record is on disk, and the map is how the process running the command reads its output",
  "src/tools/read-state.ts": "built by the run's own reads, in whichever process runs them",
  "src/tools/task-tools.ts": "tasks are on disk; the map only remembers what was last pushed to the tabs",
  "src/workspace/paths.ts": "the work root is carried on the run's record and installed in the worker",
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== "vendor" && entry !== "kit") sourceFiles(path, out);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts") && !entry.includes(".test.")) out.push(path);
  }
  return out;
}

describe("every per-session store is declared or explained", () => {
  it("finds no undeclared store", () => {
    const root = process.cwd();
    const unexplained: string[] = [];
    for (const file of sourceFiles(join(root, "src"))) {
      const text = readFileSync(file, "utf-8");
      if (!/^(?:const|let) \w+ = new (?:Map|Set)<string/m.test(text)) continue;
      if (!/^export (?:async )?function \w*Session\w*\(\s*(?:sessionId|ownerId|runtimeSessionId|childSessionId|sessionKey)/m.test(text)) continue;
      const rel = relative(root, file).replace(/\\/g, "/");
      if (text.includes("declareProcessLocalState(") || NOT_PROCESS_LOCAL[rel]) continue;
      unexplained.push(rel);
    }
    expect(unexplained, "declare it with declareProcessLocalState, or add it with its reason to NOT_PROCESS_LOCAL").toEqual([]);
  });

  it("every explained file still exists and still holds a store", () => {
    for (const rel of Object.keys(NOT_PROCESS_LOCAL)) {
      expect(readFileSync(join(process.cwd(), rel), "utf-8"), rel).toMatch(/^(?:const|let) \w+ = new (?:Map|Set)<string/m);
    }
  });
});
