/**
 * resolvePhase session-state injection — the seam that anchors a work-rooted
 * session's tools to its project.
 *
 * Regression (Jul 2 2026 food-truck-tracker run): the work-root registry, the
 * resolver, and the security-gate parity all existed and were unit-green, but
 * the session-stamp list didn't include the file tools, so the executor never
 * stamped _sessionId into their args — sessionIdOf() returned undefined and
 * the registry was dead code in live runs. The chunk worker's relative read
 * resolved to the workspace parent and only recovered because the model
 * retried with an absolute path. This suite drives the REAL dispatch phase
 * and asserts the full seam: dispatch → arg stamp → resolver anchor.
 */

import { describe, it, expect, afterEach, afterAll, beforeAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { REPEATED_CALL_NOTE, lastExchangeArgs, resolvePhase, withoutRepeatNote } from "./resolve-tool.js";
import { lastTurnOf } from "./internal-args.js";
import { markHarnessRow } from "../harness-rows.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { createContext } from "./context.js";
import type { SecurityLayer } from "../security/index.js";
import { resolveAgentPath, sessionIdOf, setSessionWorkRoot, clearSessionWorkRoot } from "../workspace/paths.js";
import { platformRoot } from "../platform-root.js";
import { toolsWhere } from "../tool-registry.js";
import { searchBase } from "../tools/glob-tool.js";
import { searchRoot } from "../tools/grep-tool.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { startAppBuildTool } from "../auto-build/app-build-tool.js";
import type { BuildPlanKickoff } from "../auto-build/kickoff.js";
import { readAppBuildWorkflow } from "../auto-build/workflow-state.js";
import { FEATURE_FLAG_ENV, createRunBuildPlanTool } from "../auto-build/tool.js";
import { planTools } from "../tools/plan-tools.js";

const SESSION = "agent-seam-test-1";
// Pure path math — nothing touches disk, so the root doesn't need to exist.
const WORK_ROOT = resolve(process.cwd(), "seam-test-project");
const dispatchKickoff: BuildPlanKickoff = async input => ({
  content: "Build orchestrator started without launching a test worker.",
  status: "running",
  session_id: "op_dispatch_test",
  metadata: { op_id: "op_dispatch_test", project_dir: input.projectDir },
});
const dispatchRunBuildPlanTool = createRunBuildPlanTool(dispatchKickoff);

afterEach(() => clearSessionWorkRoot(SESSION));

async function dispatch(name: string, args: Record<string, unknown>) {
  const ctx = createContext({
    tc: { id: "t1", name, arguments: JSON.stringify(args) },
    toolMap: new Map(),
    security: {} as SecurityLayer,
    sessionId: SESSION,
    callContext: "delegated",
  });
  const outcome = await resolvePhase(ctx);
  expect(outcome.kind).toBe("continue");
  return ctx;
}

describe("lastExchangeArgs: only the user's newest message is theirs", () => {
  const user = (content: string, more: object = {}) => ({ role: "user", content, ...more }) as ChatCompletionMessageParam;
  const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });
  const PHOTO = { images: [{ name: "shot.png", url: "/uploads/shot.png" }] };

  it("a photo with no caption says nothing, and the older message does not speak for it", () => {
    const turn = lastTurnOf(lastExchangeArgs([user("yes, fix it"), agent("Done. Anything else?"), user("", PHOTO), agent("I see a settings page.")]));
    expect(turn).toEqual({ user: "", assistant: "I see a settings page.", asked: "Done. Anything else?", fromOutside: false });
    // Control: with a caption, the caption is the message.
    expect(lastTurnOf(lastExchangeArgs([user("yes, fix it"), user("why is this red?", PHOTO)])).user).toBe("why is this red?");
  });

  it("a row the harness wrote in the user's role is not the user's message", () => {
    const nudge = markHarnessRow(user("Yes, go ahead: finish the change you described."), "nudge");
    const turn = lastTurnOf(lastExchangeArgs([agent("Shall I?"), user("not yet"), agent("Understood."), nudge]));
    expect(turn).toMatchObject({ user: "not yet", asked: "Shall I?" });
    expect(lastTurnOf(lastExchangeArgs([nudge])).user).toBe("");
  });
});

describe("work-rooted session tool anchoring (dispatch → resolver seam)", () => {
  it("read gets _sessionId stamped and its relative path anchors to the work root", async () => {
    setSessionWorkRoot(SESSION, WORK_ROOT);
    const ctx = await dispatch("read", { path: "spec/plan.md" });
    expect(ctx.args._sessionId).toBe(SESSION);
    expect(resolveAgentPath(String(ctx.args.path), sessionIdOf(ctx.args)))
      .toBe(resolve(WORK_ROOT, "spec/plan.md"));
  });

  it("every path-taking file tool is session-stamped", async () => {
    setSessionWorkRoot(SESSION, WORK_ROOT);
    for (const name of ["write", "edit", "multi_edit", "edit_lines", "delete_file", "glob", "grep"]) {
      const ctx = await dispatch(name, { path: "x.txt" });
      expect(ctx.args._sessionId, name).toBe(SESSION);
    }
  });

  it("bash defaults its cwd to the session work root", async () => {
    setSessionWorkRoot(SESSION, WORK_ROOT);
    const ctx = await dispatch("bash", { command: "npm test" });
    expect(ctx.args._cwd).toBe(WORK_ROOT);
  });

  // 2026-12-21: process_start named no folder in a chat working in a new app's
  // folder, ran `npm install` in the workspace root and installed whatever
  // package.json sat there. Every tool that runs a model-written command is
  // anchored where the session's bash is, or says here why it is not, so a
  // new one fails until it is placed.
  it("every tool that runs a model-written command starts in the session work root unless it names its own folder", async () => {
    const OWN_FOLDER: Record<string, string> = {
      app_serve_backend: "runs in the app's own folder, workspace/apps/<app_id>",
      app_serve_frontend: "runs in the app's own folder, workspace/apps/<app_id>",
    };
    setSessionWorkRoot(SESSION, WORK_ROOT);
    const shellTools = toolsWhere((row) => row.shellCommand !== undefined);
    expect(shellTools).toEqual(expect.arrayContaining(["bash", "process_start", "process_restart"]));
    for (const name of shellTools) {
      if (OWN_FOLDER[name]) continue;
      const ctx = await dispatch(name, { command: "npm install" });
      expect(ctx.args._cwd, name).toBe(WORK_ROOT);
    }
    expect(Object.keys(OWN_FOLDER).filter((name) => !shellTools.includes(name))).toEqual([]);
  });

  it("a session without a work root is unchanged — no bash cwd, default anchor", async () => {
    const bashCtx = await dispatch("bash", { command: "ls" });
    expect(bashCtx.args._cwd).toBeUndefined();
    const readCtx = await dispatch("read", { path: "notes.txt" });
    expect(resolveAgentPath(String(readCtx.args.path), sessionIdOf(readCtx.args)))
      .toBe(resolveAgentPath("notes.txt"));
  });

  it("glob/grep search bases anchor to the work root, explicit path and default", () => {
    setSessionWorkRoot(SESSION, WORK_ROOT);
    expect(searchBase("src", SESSION)).toBe(resolve(WORK_ROOT, "src"));
    expect(searchBase(undefined, SESSION)).toBe(WORK_ROOT);
    expect(searchRoot({ path: "src", _sessionId: SESSION })).toBe(resolve(WORK_ROOT, "src"));
    expect(searchRoot({ _sessionId: SESSION })).toBe(WORK_ROOT);
  });
});

describe("app-build trusted session stamping (canonical dispatch seam)", () => {
  const SESSION_ID = "app-build-dispatch-session";
  let dataDir: string;
  let previousDataDir: string | undefined;
  let previousFeatureFlag: string | undefined;

  beforeAll(() => {
    setAriRequired(false);
    previousDataDir = process.env.LAX_DATA_DIR;
    previousFeatureFlag = process.env[FEATURE_FLAG_ENV];
    dataDir = mkdtempSync(join(tmpdir(), "app-build-dispatch-"));
    process.env.LAX_DATA_DIR = dataDir;
    delete process.env[FEATURE_FLAG_ENV];
  });

  afterAll(() => {
    setAriRequired(true);
    if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = previousDataDir;
    if (previousFeatureFlag === undefined) delete process.env[FEATURE_FLAG_ENV];
    else process.env[FEATURE_FLAG_ENV] = previousFeatureFlag;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function dispatchAppBuild(
    name: "start_app_build" | "run_build_plan",
    args: Record<string, unknown>,
  ) {
    const tool = name === "start_app_build"
      ? startAppBuildTool
      : dispatchRunBuildPlanTool;
    return dispatchOne(
      { id: `call-${name}`, name, args },
      {
        toolMap: new Map([[name, tool]]),
        security: undefined as never,
        sessionId: SESSION_ID,
        callContext: "local",
      },
    );
  }

  it("stamps start_app_build and run_build_plan with the trusted session, linking the build to the chat", async () => {
    const started = await dispatchAppBuild("start_app_build", { concept: "a calendar" });
    expect(started.isError).toBe(false);
    expect(readAppBuildWorkflow(SESSION_ID)).toMatchObject({ phase: "planning" });

    const projectDir = join(dataDir, "calendar-project");
    const finalized = await dispatchAppBuild("run_build_plan", { project_dir: projectDir });
    expect(finalized.isError).toBe(false);
    expect(finalized.status).toBe("running");
    expect(readAppBuildWorkflow(SESSION_ID)).toMatchObject({
      phase: "running",
      projectDir,
      opId: "op_dispatch_test",
    });
  });
});

// Drive resolvePhase without asserting a specific outcome — the anti-brick gate
// HALTs, so the work-root helper (which expects "continue") can't be reused.
async function resolveRaw(name: string, args: Record<string, unknown>, sessionId?: string, callContext: "local" | "api" | "delegated" | "cron" = "api") {
  const ctx = createContext({
    tc: { id: "p1", name, arguments: JSON.stringify(args) },
    toolMap: new Map(),
    security: {} as SecurityLayer,
    sessionId,
    callContext,
  });
  const outcome = await resolvePhase(ctx);
  return { ctx, outcome };
}

describe("protected-file anti-brick gate keys on the edit family, not a name list (TD-5)", () => {
  // "src/tool-execution/" is a protected engine-core tree (config/protected-files.json).
  // The gate judges the file the tool will write, so the engine's own copy is
  // named by its absolute path here.
  const PROTECTED = join(platformRoot(), "src/tool-execution/resolve-tool.ts");

  it("blocks EVERY write-class file tool — including the multi_edit/edit_lines synonyms", async () => {
    // Pre-fix the gate was ["write","edit","delete_file"], so multi_edit and
    // edit_lines slipped through with identical blast radius. All five map to
    // ARI action "write" and must be blocked.
    for (const name of ["write", "edit", "multi_edit", "edit_lines", "delete_file"]) {
      const { ctx, outcome } = await resolveRaw(name, { path: PROTECTED });
      expect(outcome.kind, name).toBe("halt");
      expect(ctx.allowed, name).toBe(false);
      const msg = ctx.msgs.at(-1);
      expect(String(msg?.content), name).toContain("BLOCKED");
      expect(ctx.result?.status, name).toBe("blocked");
      expect((msg as { _block?: { layer: string } })._block?.layer, name).toBe("protected-files");
    }
  });

  it("does not block reads or edits to non-protected project files", async () => {
    const read = await resolveRaw("read", { path: PROTECTED });
    expect(read.outcome.kind).toBe("continue");
    const userFile = await resolveRaw("multi_edit", { path: "some/user/project/app.ts" });
    expect(userFile.outcome.kind).toBe("continue");
    expect(userFile.ctx.allowed).not.toBe(false);
  });

  // A relative path lands where the write tool puts it: the session's work root.
  // Judged at the install root instead, a code session in any other project was
  // refused its own src/index.ts and src/server/… as "engine core" (2026-10-26).
  it("a relative engine-shaped path is that project's own file in another project, and the engine's only in the engine", async () => {
    const project = mkdtempSync(join(tmpdir(), "lax-other-project-"));
    try {
      setSessionWorkRoot("sess-other-project", project);
      for (const path of ["src/index.ts", "src/server/index.ts", "src/tool-execution/resolve-tool.ts"]) {
        const { outcome } = await resolveRaw("write", { path, content: "x" }, "sess-other-project");
        expect(outcome.kind, path).toBe("continue");
      }
      setSessionWorkRoot("sess-engine", platformRoot());
      const engine = await resolveRaw("write", { path: "src/tool-execution/resolve-tool.ts", content: "x" }, "sess-engine");
      expect(engine.outcome.kind).toBe("halt");
    } finally {
      clearSessionWorkRoot("sess-other-project");
      clearSessionWorkRoot("sess-engine");
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("session-repeat dedup exempts stateful tools", () => {
  // Regression (Jul 23 2026): a repeated `browser {action:"snapshot", full:true}`
  // was served a 3-hour-old cached login-page snapshot after the user had
  // logged in — the agent concluded the browser was wedged. Stateful tools
  // whose results read live external state must re-execute on identical args.
  const PRIOR_RESULT = "stale prior result";

  function priorMessagesFor(name: string, args: Record<string, unknown>): ChatCompletionMessageParam[] {
    return [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "prior-1", type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
      { role: "tool", tool_call_id: "prior-1", content: PRIOR_RESULT },
    ] as unknown as ChatCompletionMessageParam[];
  }

  async function resolveRepeat(name: string, args: Record<string, unknown>) {
    const ctx = createContext({
      tc: { id: "repeat-1", name, arguments: JSON.stringify(args) },
      toolMap: new Map(),
      security: {} as SecurityLayer,
      sessionId: "dedup-test-session",
      callContext: "api",
      priorMessages: priorMessagesFor(name, args),
    });
    const outcome = await resolvePhase(ctx);
    return { ctx, outcome };
  }

  it("an identical browser snapshot re-executes — no cached replay, no repeat hint", async () => {
    const { ctx, outcome } = await resolveRepeat("browser", { action: "snapshot", full: true });
    expect(outcome.kind).toBe("continue");
    expect(ctx.msgs.some(m => String(m.content).includes("[REPEATED CALL"))).toBe(false);
  });

  it("every stateful exemption re-executes on identical args", async () => {
    for (const name of [
      "browser", "process_start", "process_status", "process_list",
      "op_status", "op_wait", "session_status", "agent_status", "agent_output",
      "screen_capture", "camera_capture", "clipboard_read", "computer",
    ]) {
      const { ctx, outcome } = await resolveRepeat(name, {});
      expect(outcome.kind, name).toBe("continue");
      expect(ctx.msgs.some(m => String(m.content).includes("[REPEATED CALL")), name).toBe(false);
    }
  });

  it("an identical read still dedups — cached result returned with the repeat hint", async () => {
    const { ctx, outcome } = await resolveRepeat("read", { path: "notes.txt" });
    expect(outcome.kind).toBe("halt");
    const msg = ctx.msgs.at(-1);
    expect(String(msg?.content)).toContain("[REPEATED CALL");
    expect(String(msg?.content)).toContain(PRIOR_RESULT);
    // The replay is a tool message like any other: it carries its status.
    expect((msg as { _status?: string })._status).toBe("ok");
  });

  // From the second repeat on, the newest identical call is itself a replay.
  // Replayed as it stood, each repeat came back one note longer than the last:
  // the model paid for it, and the loop guard, which ends a turn on "same call,
  // same result", never saw the same result twice (56 calls, 2026-11-26).
  it("a replay of a replay is the first result under one note, the same text every time", () => {
    const once = `${REPEATED_CALL_NOTE}${PRIOR_RESULT}`;
    expect(withoutRepeatNote(PRIOR_RESULT)).toBe(PRIOR_RESULT);
    expect(withoutRepeatNote(once)).toBe(PRIOR_RESULT);
    expect(withoutRepeatNote(`${REPEATED_CALL_NOTE}${REPEATED_CALL_NOTE}${once}`)).toBe(PRIOR_RESULT);
    // A result that only mentions the note further in is left alone.
    expect(withoutRepeatNote(`first line\n${once}`)).toBe(`first line\n${once}`);
  });

  it("the third identical call gets the same text as the second: one note, the first result", async () => {
    const args = JSON.stringify({ path: "notes.txt" });
    const call = (id: string) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read", arguments: args } }] });
    const ctx = createContext({
      tc: { id: "repeat-3", name: "read", arguments: args },
      toolMap: new Map(), security: {} as SecurityLayer, sessionId: "dedup-test-session", callContext: "api",
      priorMessages: [
        call("first"), { role: "tool", tool_call_id: "first", content: PRIOR_RESULT },
        call("second"), { role: "tool", tool_call_id: "second", content: `${REPEATED_CALL_NOTE}${PRIOR_RESULT}` },
      ] as unknown as ChatCompletionMessageParam[],
    });
    expect((await resolvePhase(ctx)).kind).toBe("halt");
    expect(String(ctx.msgs.at(-1)?.content)).toBe(`${REPEATED_CALL_NOTE}${PRIOR_RESULT}`);
  });

  // Only a success is replayed. The guard used to match the bare `[error]`
  // header, so a failure whose header carried metadata (`[error, exit_code=1]`)
  // was served back as the answer to a retry.
  it("a prior failure is never replayed — read off the message's carry, or its header for a row written before the carry", async () => {
    const args = { path: "notes.txt" };
    const prior = (content: string, carry?: { _status: string }) => [
      { role: "assistant", content: null, tool_calls: [{ id: "prior-1", type: "function", function: { name: "read", arguments: JSON.stringify(args) } }] },
      { role: "tool", tool_call_id: "prior-1", content, ...carry },
    ] as unknown as ChatCompletionMessageParam[];
    for (const priorMessages of [
      prior("[error, exit_code=1]\nboom", { _status: "error" }),
      prior("[blocked, layer=\"security\"]\nrefused", { _status: "blocked" }),
      prior("[error, exit_code=1]\nboom"),
      prior("[declined]\nno"),
    ]) {
      const ctx = createContext({
        tc: { id: "repeat-2", name: "read", arguments: JSON.stringify(args) },
        toolMap: new Map(), security: {} as SecurityLayer, sessionId: "dedup-test-session", callContext: "api", priorMessages,
      });
      expect((await resolvePhase(ctx)).kind, String(priorMessages[1].content)).toBe("continue");
      expect(ctx.msgs.some((m) => String(m.content).includes("[REPEATED CALL"))).toBe(false);
    }
  });
});

describe("plan mode judges sql_query by its readonly flag", () => {
  // sql_query was whitelisted by name, so `readonly:false` — a mutation the
  // tool itself allows — ran under a mode whose premise is that nothing it
  // permits changes the world.
  const SID = "plan-mode-sql";
  const sql = (args: Record<string, unknown>) => resolveRaw("sql_query", { database: "x.db", query: "delete from t", ...args }, SID);

  it("refuses readonly:false and allows the default read-only form", async () => {
    await planTools[0].execute({ _sessionId: SID });
    try {
      const mutation = await sql({ readonly: false });
      expect(mutation.outcome.kind).toBe("halt");
      expect(mutation.ctx.allowed).toBe(false);
      expect(String(mutation.ctx.msgs.at(-1)?.content)).toContain("Plan mode is active");
      // A refusal, recorded as one: the status header and the block record
      // the event log reads, not a raw string it logs as ok.
      expect(String(mutation.ctx.msgs.at(-1)?.content)).toMatch(/^\[blocked/);
      expect((mutation.ctx.msgs.at(-1) as { _block?: { layer: string } })._block?.layer).toBe("plan-mode");
      expect((await sql({})).outcome.kind).toBe("continue");
      expect((await sql({ readonly: true })).outcome.kind).toBe("continue");
    } finally {
      await planTools[1].execute({ _sessionId: SID });
    }
    expect((await sql({ readonly: false })).outcome.kind).toBe("continue");
  });
});

describe("trusted call context metadata", () => {
  it("does not derive privileges from session id prefixes", async () => {
    expect((await resolveRaw("read", { path: "x" }, "chat-looking-session")).ctx.callContext).toBe("api");
    expect((await resolveRaw("read", { path: "x" }, "worker-app", "delegated")).ctx.callContext).toBe("delegated");
    expect((await resolveRaw("read", { path: "x" }, "chat-forged", "api")).ctx.callContext).toBe("api");
    expect((await resolveRaw("read", { path: "x" }, "anything", "local")).ctx.callContext).toBe("local");
  });
});
