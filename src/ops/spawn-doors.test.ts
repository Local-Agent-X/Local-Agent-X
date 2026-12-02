// Every door that starts an agent run carries who started the caller's work
// (ops/delegation.ts delegationFrom, Op.startedBy), so work someone else
// started stays theirs however it is handed on: a sub-agent spawned, an agent
// woken or escalated to, another personal agent asked, a build's workers. A
// door that passes no delegation must be named below with why the run it
// starts is only ever the owner's or the app's.
//
// The scan reads each call's own argument text, so a new call to one of these
// in a file that has none fails until it passes `delegation` or is named here.
// What the stamp does at the gates is in mcp-serve/peer-who-asked.test.ts.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SRC = join(process.cwd(), "src");

/** The calls that start an agent run. */
const DOORS = ["invokeAgent", "invokeDefinition", "runAgentViaCanonical", "startPersonalAgentRun"] as const;

/** `<file> <door>` → why its calls pass no delegation: the run is the owner's
 *  or the app's, never work a turn someone else started hands on. */
const OWNER_OR_APP_ONLY: Readonly<Record<string, string>> = {
  "src/agents/invoke.ts invokeDefinition": "invokeAgent passes its caller's opts through, delegation included",
  "src/agents/job-triggers.ts startPersonalAgentRun": "a personal agent's job firing on its trigger: a job only the owner sets up (agent_change is changesApp)",
  "src/agents/scheduled-run.ts startPersonalAgentRun": "a schedule firing: only the owner schedules work (schedulesWork)",
  "src/agents/scheduled-run.ts invokeAgent": "a schedule firing: only the owner schedules work (schedulesWork)",
  "src/autopilot/round-agent.ts runAgentViaCanonical": "an autopilot round: autopilot starts only on the owner's word (autopilot_start is changesApp)",
  "src/rooms/room-message.ts startPersonalAgentRun": "a message the owner typed in a room, or a room agent's answer to it; a caller's turn runs in its own thread, never a room",
  "src/routes/agents/personal.ts startPersonalAgentRun": "the owner's Run now, an /api route: a turn someone else started is refused any request to this server (own-server-change-gate.ts)",
  "src/routes/agents/templates.ts invokeDefinition": "the owner's spawn from a template, an /api route: a turn someone else started is refused any request to this server (own-server-change-gate.ts)",
  "src/routes/chat/delegation-handoff.ts runAgentViaCanonical": "the handoff's one-shot acknowledgement, with no tools, in the turn itself; the worker it hands off to is stamped in the same file",
  "src/server/background-jobs/cron-runner.ts runAgentViaCanonical": "a cron job firing: only the owner schedules work (schedulesWork)",
  "src/server/background-jobs/dream-check.ts runAgentViaCanonical": "the app's own memory consolidation, on idle",
  "src/server/background-jobs/review-fork.ts runAgentViaCanonical": "the app's own review of a finished turn, with its own hand-picked tools; a caller's thread is never skill-reviewed (record-outcome.ts)",
  "src/server/background-jobs/self-edit-surgeon-runner.ts runAgentViaCanonical": "a self_edit run: self_edit is changesApp, refused to a turn someone else started",
  "src/server/background-jobs/worker-runner.ts runAgentViaCanonical": "the worker-session runner: dispatchToWorker has no caller in src/, so nothing hands it work; a door that adds one passes the starting op's delegation",
  "src/server/voice-ws.ts runAgentViaCanonical": "the owner's spoken turn, which is its own turn (who asked is read from its session, not its op)",
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** The argument text of the call whose `(` is at `open`. */
function argumentsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

interface Call { key: string; line: number; passes: boolean }

function doorCalls(): Call[] {
  const calls: Call[] = [];
  const pattern = new RegExp(`\\b(${DOORS.join("|")})\\(`, "g");
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf-8");
    const rel = relative(process.cwd(), file).split(sep).join("/");
    for (const match of text.matchAll(pattern)) {
      const at = match.index ?? 0;
      const lineStart = text.lastIndexOf("\n", at) + 1;
      const before = text.slice(lineStart, at);
      // A comment, or the door's own declaration.
      if (/^\s*(\*|\/\/)/.test(before) || /\bfunction\s*$/.test(before)) continue;
      calls.push({
        key: `${rel} ${match[1]}`,
        line: text.slice(0, at).split("\n").length,
        passes: /\bdelegation\b/.test(argumentsAt(text, at + match[0].length - 1)),
      });
    }
  }
  return calls;
}

describe("every door that starts an agent run", () => {
  const calls = doorCalls();

  it("finds the doors (the scan reads real calls)", () => {
    expect(calls.some((c) => c.key === "src/agents/tools.ts invokeAgent")).toBe(true);
    expect(calls.some((c) => c.key === "src/agents/personal-runs.ts invokeDefinition")).toBe(true);
  });

  it("passes a delegation, or is named as only ever the owner's or the app's with the reason", () => {
    const unmarked = calls.filter((c) => !c.passes && !(c.key in OWNER_OR_APP_ONLY)).map((c) => `${c.key}:${c.line}`);
    expect(unmarked, "pass `delegation: delegationFrom(session, op)` (ops/delegation.ts), or name it in OWNER_OR_APP_ONLY with the reason").toEqual([]);
  });

  it("names only doors that still pass none", () => {
    for (const [key, why] of Object.entries(OWNER_OR_APP_ONLY)) {
      expect(calls.some((c) => c.key === key && !c.passes), `${key} no longer has a call without a delegation: remove it`).toBe(true);
      expect(why.trim(), key).not.toBe("");
    }
  });
});
