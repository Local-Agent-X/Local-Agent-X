/**
 * Long-running process tool family — the process_* ToolDefinitions.
 *
 * Why: bash is synchronous. Commands that take minutes (ollama pull,
 * npm install, training jobs) either time out or block the entire turn
 * waiting for an empty stdout. The agent has had to escalate to
 * op_submit_async — which spawns a whole subprocess agent driven by an
 * LLM — just to "wait for a command." That's the wrong altitude.
 *
 * process_* gives the model a session abstraction in the SAME process:
 *
 *   process_start({command}) -> {status: running, session_id: x}
 *   process_status({session_id: x, lines?: 50}) -> {ok, exit_code?, running}
 *   process_kill({session_id: x}) -> {ok}
 *   process_list() -> {ok, all sessions}
 *
 * State and spawn/kill mechanics live in process-session.ts; this module is
 * just the tool surface over those helpers.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { getSandboxStatus, SANDBOX_PROOF_PENDING_RETRY, SandboxProofPendingError } from "../sandbox/index.js";
import { awaitCageReady, cageNotReady } from "./caged-spawn.js";
import { reclaimPort } from "./dev-server-readiness.js";
import { pidsOnPortAsync } from "./port-holders.js";
import { ok, err, asyncSessionStarted } from "./result-helpers.js";
import { sessionIdOf } from "../workspace/paths.js";
import { callContextOf, cwdOf } from "../tool-execution/internal-args.js";
import { commandedShellFor } from "../security/layer/index.js";
import {
  SESSIONS,
  gcSessions,
  startSession,
  killSession,
  keepSession,
  tailLines,
} from "./process-session.js";
import { forgetKeptProcess, listKeptProcesses } from "./kept-processes.js";
import { pastSessionNote, pastSessionStatus } from "./process-past.js";
import { sleep } from "../util/time.js";
import { resolveSecretEnv, secretEnvOf, type ResolvedSecretEnv, type SecretEnv } from "./shell-secret-env.js";

/** The commanded shell for this call's own turn (security/layer/commanded-shell.ts). */
const commandedShellOf = (args: Record<string, unknown>) => commandedShellFor({ sessionId: sessionIdOf(args), callContext: callContextOf(args) });

// Where a start runs: the folder the call names, else the one the dispatcher
// anchored the call at (`cwdOf`: the chat's project folder, an agent's
// worktree), which is where the same session's bash runs and where the shell
// gate judged the command's relative paths. Neither: startSession's own
// default, the workspace. A restart of a tracked session keeps that session's
// folder.
const CWD_PARAM = {
  type: "string",
  description: "Working directory (optional). Defaults to the folder this chat works in, where bash runs; the workspace when it has none.",
};

const SECRET_ENV_PARAM = {
  type: "object",
  description: "Vault secrets for the process as environment variables: { ENV_VAR: SECRET_NAME }, e.g. { \"SUPABASE_ACCESS_TOKEN\": \"SUPABASE_TOKEN\" }. The value goes into the process environment only and is scrubbed from everything process_status returns. Never put a credential in env or the command.",
};

/** The vault values for a call's secret_env, read now, judged against the
 *  command they go to. A string is the refusal. */
const KEEP_RUNNING_PARAM = {
  type: "boolean",
  description: "Start this program again every time Local Agent X starts, until process_kill stops it. For a server the user keeps using (a game, a home dashboard, an app backend outside workspace/apps) that must survive an app restart or update. Instead of a Windows Startup file, a scheduled task or a window of its own: a kept program stays one LAX runs, so its output, its port in the in-app browser and its stop stay here. Only when the user wants it to outlast this task.",
};

/** The kept-program line a start or restart result carries. */
function keptNote(key: string | undefined): string {
  return key ? `\nKept running (${key}): Local Agent X starts it again every time it starts, until process_kill stops it.` : "";
}

function sessionSecrets(names: SecretEnv | null, command: string): { names: SecretEnv; resolved: ResolvedSecretEnv } | undefined | string {
  if (!names) return undefined;
  const resolved = resolveSecretEnv(names, command);
  return "refusal" in resolved ? resolved.refusal : { names, resolved };
}

// ── process_start ────────────────────────────────────────────────────────

export const processStartTool: ToolDefinition = {
  name: "process_start",
  description:
    "Start a long-running shell command as a background session. Returns a session_id immediately; the command continues to run. Use process_status to poll for output and exit code, process_kill to terminate. Prefer this over bash for any command that may take more than a few seconds (ollama pull, npm install, training jobs, downloads). Bash is synchronous and will time out or return empty stdout for TTY-only progress. A stored key goes in secret_env, never in env or the command.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run." },
      cwd: CWD_PARAM,
      env: { type: "object", description: "Extra env vars (optional)." },
      secret_env: SECRET_ENV_PARAM,
      keep_running: KEEP_RUNNING_PARAM,
    },
    required: ["command"],
  },
  async execute(args, signal?: AbortSignal): Promise<ToolResult> {
    gcSessions();
    const command = String(args.command || "").trim();
    if (!command) return err("process_start: command is required");

    const cwd = (typeof args.cwd === "string" && args.cwd) || cwdOf(args);
    const env = args.env as Record<string, string> | undefined;
    let secrets;
    try { secrets = sessionSecrets(secretEnvOf(args), command); } catch (e) { return err(`process_start: ${(e as Error).message}`); }
    if (typeof secrets === "string") return err(`process_start: ${secrets}`);

    // startSession cannot wait for a Windows cage still proving its fence or
    // still being granted the workspace, and would refuse; this tool can, so
    // the command starts once the cage is ready.
    try {
      await awaitCageReady(signal);
    } catch (e) {
      return err(`process_start: ${(e as Error).message}`);
    }
    if (signal?.aborted) return err("process_start: aborted before the command started.");
    const res = startSession(command, cwd, env, sessionIdOf(args), secrets, commandedShellOf(args));
    if ("error" in res) return cageNotReady(res.cause, err(`process_start: spawn failed: ${res.error}`));
    const { session } = res;
    const kept = args.keep_running === true ? keepSession(session) : undefined;

    return asyncSessionStarted(
      session.sessionId,
      `Started session ${session.sessionId}: ${command.slice(0, 80)}${command.length > 80 ? "..." : ""}\nPoll with process_status({session_id: "${session.sessionId}"}). Kill with process_kill.${keptNote(kept)}`,
      { command, pid: session.pid, ...(kept ? { kept_as: kept } : {}) },
    );
  },
};

// ── process_status ───────────────────────────────────────────────────────

export const processStatusTool: ToolDefinition = {
  name: "process_status",
  description:
    "Poll a process started via process_start. Returns the latest tail of stdout/stderr plus running/exit_code state. Use lines to control output tail size (default 80, max 500). When status returns running:false, the session is done and exit_code is final.",
  parameters: {
    type: "object",
    properties: {
      session_id: { type: "string", description: "ID returned by process_start." },
      lines: { type: "number", description: "Number of trailing output lines to return (default 80, max 500)." },
    },
    required: ["session_id"],
  },
  async execute(args): Promise<ToolResult> {
    const sessionId = String(args.session_id || "").trim();
    if (!sessionId) return err("process_status: session_id is required");
    const requested = typeof args.lines === "number" ? args.lines : 80;
    const lines = Math.max(1, Math.min(500, Math.floor(requested)));
    const session = SESSIONS.get(sessionId);
    // One memory no longer holds: it ended more than five minutes ago, or the
    // app stopped while it ran. The ledger says which, with its last output.
    if (!session) {
      return pastSessionStatus(sessionId, lines)
        ?? err(`process_status: there is no record of a session "${sessionId}". process_list shows the sessions there are.`);
    }
    const stdoutTail = tailLines(session.stdout, lines);
    const stderrTail = tailLines(session.stderr, lines);
    const isRunning = session.exitedAt === null;
    const durationMs = (session.exitedAt ?? Date.now()) - session.startedAt;

    let body: string;
    if (!stdoutTail && !stderrTail) {
      body = isRunning
        ? `[no captured output yet — ${durationMs}ms elapsed. The command may write progress to TTY only; check filesystem or service API to verify forward motion.]`
        : `[exit ${session.exitCode === null ? "?" : session.exitCode} in ${durationMs}ms — no captured output. If this was a TTY-only progress UI (ollama, winget, npm install), verify success via filesystem or REST API rather than relying on stdout.]`;
    } else {
      body = stdoutTail + (stderrTail ? `\n[stderr]\n${stderrTail}` : "");
    }

    const meta: Record<string, unknown> = {
      running: isRunning,
      duration_ms: durationMs,
      pid: session.pid,
      truncated: session.truncated || undefined,
      total_bytes: session.totalBytes,
    };
    if (!isRunning) meta.exit_code = session.exitCode;

    return ok(body, meta);
  },
};

// ── process_kill ─────────────────────────────────────────────────────────

export const processKillTool: ToolDefinition = {
  name: "process_kill",
  description: "Terminate a running process_start session. No-op if the session has already exited. A kept program (keep_running) is stopped for good: it no longer starts with Local Agent X.",
  parameters: {
    type: "object",
    properties: {
      session_id: { type: "string" },
    },
    required: ["session_id"],
  },
  async execute(args): Promise<ToolResult> {
    const sessionId = String(args.session_id || "").trim();
    if (!sessionId) return err("process_kill: session_id is required");
    const session = SESSIONS.get(sessionId);
    if (!session) {
      const past = pastSessionNote(sessionId);
      return past ? ok(`Session ${sessionId} is not running, so there is nothing to kill. ${past}`) : err(`process_kill: no such session "${sessionId}"`);
    }
    if (session.exitedAt !== null) {
      if (session.keptAs) forgetKeptProcess(session.keptAs);
      return ok(`Session ${sessionId} already exited (code=${session.exitCode}).${session.keptAs ? " It is no longer kept: it will not start with Local Agent X again." : ""}`);
    }
    try {
      const pid = session.child?.pid;
      killSession(session);
      return ok(
        `Killed session ${sessionId} (pid=${pid ?? "?"}).`,
        {
          recovery:
            "Killing the process does not guarantee a network port it held is immediately free. " +
            "To restart a server on the same port, confirm with process_list and use " +
            "process_restart({ command, port }) to reclaim the port cleanly rather than assuming it's free.",
        },
      );
    } catch (e) {
      return err(`process_kill: ${(e as Error).message}`);
    }
  },
};

// ── process_restart ──────────────────────────────────────────────────────

export const processRestartTool: ToolDefinition = {
  name: "process_restart",
  description:
    "Restart: reclaims a port held by a stale/orphaned process, then starts fresh. Use when an edit won't take effect because an old process is still serving. Pass session_id to replace a tracked session (reusing its command/cwd/env unless overridden), and/or port to first kill whatever is listening on that port before starting — so the new process won't hit EADDRINUSE. The port reclaim kills every holder except Local Agent X itself and the processes it runs for itself (its browser, sidecars); a port one of those holds is reported as still held and nothing is started. Returns a NEW session_id.",
  parameters: {
    type: "object",
    properties: {
      session_id: { type: "string", description: "Tracked session to replace (optional)." },
      command: { type: "string", description: "Command to start. Required unless session_id is given." },
      port: { type: "number", description: "TCP port to reclaim before starting (optional)." },
      cwd: CWD_PARAM,
      env: { type: "object", description: "Extra env vars (optional)." },
      secret_env: { ...SECRET_ENV_PARAM, description: `${SECRET_ENV_PARAM.description} Restarting a session_id with no other change reuses its secret_env.` },
      keep_running: { ...KEEP_RUNNING_PARAM, description: `${KEEP_RUNNING_PARAM.description} Restarting a kept session keeps the new one unless this is false.` },
    },
    required: [],
  },
  async execute(args, signal?: AbortSignal): Promise<ToolResult> {
    gcSessions();

    let command = typeof args.command === "string" ? args.command.trim() : "";
    let cwd = typeof args.cwd === "string" ? args.cwd : undefined;
    let env = args.env as Record<string, string> | undefined;
    let secretEnv;
    try { secretEnv = secretEnvOf(args); } catch (e) { return err(`process_restart: ${(e as Error).message} Nothing was stopped or started.`); }

    // Before anything is killed: a cage still proving its fence after the wait,
    // or one whose grants failed, would refuse the new start, leaving the old
    // process dead and nothing in its place.
    try {
      await awaitCageReady(signal);
    } catch (e) {
      return err(`process_restart: ${(e as Error).message} Nothing was stopped or started.`);
    }
    if (signal?.aborted) return err("process_restart: aborted; nothing was stopped or started.");
    if (process.platform === "win32" && getSandboxStatus().proofPending) {
      return cageNotReady(new SandboxProofPendingError(), err(`process_restart: ${SANDBOX_PROOF_PENDING_RETRY} Nothing was stopped or started.`));
    }

    // Replace a tracked session: inherit its command/cwd/env, kill it, wait.
    const oldSessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
    const old = oldSessionId ? SESSIONS.get(oldSessionId) : undefined;
    if (oldSessionId && !old) {
      const past = pastSessionNote(oldSessionId);
      return err(past
        ? `process_restart: session "${oldSessionId}" is not running. ${past} Nothing was stopped or started: start it with process_start.`
        : `process_restart: no such session "${oldSessionId}"`);
    }
    const keepKey = old?.keptAs;
    // Only an unchanged respawn reuses the session's secret_env: the user okayed
    // that program with those secrets, so a new command, cwd or env names it again.
    if (old && !secretEnv && !command && cwd === undefined && env === undefined) secretEnv = old.secretEnv ?? null;
    const secrets = sessionSecrets(secretEnv, command || old?.command || "");
    if (typeof secrets === "string") return err(`process_restart: ${secrets} Nothing was stopped or started.`);
    if (old) {
      if (!command) command = old.command;
      if (cwd === undefined) cwd = old.cwdHint;
      if (env === undefined) env = old.envHint;
      // The kept record outlives the swap: a replacement that fails to start
      // leaves it, so the program still comes back with the next launch.
      old.keptAs = undefined;
      killSession(old);
      const deadline = Date.now() + 3000;
      while (old.exitedAt === null && Date.now() < deadline) await sleep(100);
    }

    if (!command) return err("process_restart: command is required (or pass a session_id to reuse one)");

    // Reclaim the port BEFORE starting so the new process doesn't EADDRINUSE.
    // The one reclaim the dev-server lifecycle also uses: it spares this
    // process and the processes LAX runs for itself, so a port one of those
    // holds is never freed by killing it and there is nothing to wait for.
    const port = typeof args.port === "number" ? Math.floor(args.port) : undefined;
    if (port !== undefined && port > 0) {
      const killed = reclaimPort(port, process.pid, process.ppid, sessionIdOf(args));
      const deadline = Date.now() + (killed.length > 0 ? 5000 : 0);
      while (((await pidsOnPortAsync(port)) ?? []).length > 0 && Date.now() < deadline) await sleep(200);
      const held = (await pidsOnPortAsync(port)) ?? [];
      if (held.length > 0) {
        return err(
          `process_restart: port ${port} is still held by pid(s) ${held.join(", ")}` +
          `${killed.length > 0 ? ` after killing ${killed.join(", ")}` : ""}. ` +
          `A holder that is Local Agent X itself, a process it runs for itself (its browser, a sidecar), or a process another chat or worker started is never killed — use another port. Not starting a doomed process.`,
        );
      }
    }

    const res = startSession(command, cwd || cwdOf(args), env, sessionIdOf(args), secrets, commandedShellOf(args));
    if ("error" in res) return cageNotReady(res.cause, err(`process_restart: spawn failed: ${res.error}`));
    const { session } = res;
    const keep = args.keep_running === true || (keepKey !== undefined && args.keep_running !== false);
    const kept = keep ? keepSession(session, keepKey) : undefined;
    if (!keep && keepKey !== undefined) forgetKeptProcess(keepKey);

    // Confirm the new process actually grabbed the port.
    let listenCheck = "skipped (no port)";
    let boundPort: boolean | undefined;
    if (port !== undefined && port > 0) {
      boundPort = false;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        // A grandchild (e.g. node under bash) holds the port, not necessarily
        // session.pid itself — so "non-empty" is the signal we want.
        if (((await pidsOnPortAsync(port)) ?? []).length > 0) { boundPort = true; break; }
        await sleep(200);
      }
      listenCheck = boundPort ? `listening on ${port}` : `NOT yet listening on ${port} (process may still be starting)`;
    }

    return asyncSessionStarted(
      session.sessionId,
      `Restarted as session ${session.sessionId}: ${command.slice(0, 80)}${command.length > 80 ? "..." : ""}\nListening check: ${listenCheck}\nPoll with process_status({session_id: "${session.sessionId}"}).${keptNote(kept)}`,
      { command, pid: session.pid, bound_port: boundPort, ...(kept ? { kept_as: kept } : {}) },
    );
  },
};

// ── process_list ─────────────────────────────────────────────────────────

export const processListTool: ToolDefinition = {
  name: "process_list",
  description: "List all known process_start sessions (running and recently exited), and the kept programs (keep_running) that start with Local Agent X. Useful for orienting after a restart or when an earlier session_id was lost.",
  parameters: { type: "object", properties: {} },
  async execute(): Promise<ToolResult> {
    gcSessions();
    const kept = listKeptProcesses();
    if (SESSIONS.size === 0 && kept.length === 0) return ok("No active or recent sessions.");
    const lines: string[] = [];
    const short = (cmd: string): string => cmd.length > 60 ? cmd.slice(0, 60) + "..." : cmd;
    for (const s of SESSIONS.values()) {
      const dur = (s.exitedAt ?? Date.now()) - s.startedAt;
      const state = s.exitedAt === null ? "running" : `exited(${s.exitCode})`;
      lines.push(`${s.sessionId}  ${state.padEnd(13)}  ${dur}ms  pid=${s.pid ?? "?"}  ${short(s.command)}${s.keptAs ? `  [kept ${s.keptAs}]` : ""}`);
    }
    // A kept program with no live session did not start at the last launch,
    // or ended on its own since: it starts again at the next one.
    const live = new Set([...SESSIONS.values()].filter((s) => s.exitedAt === null).map((s) => s.keptAs));
    for (const k of kept) if (!live.has(k.key)) lines.push(`${k.key}  kept, not running  starts with Local Agent X  ${short(k.command)}`);
    return ok(lines.join("\n"), { count: SESSIONS.size, kept: kept.length });
  },
};

export const processTools: ToolDefinition[] = [
  processStartTool,
  processStatusTool,
  processKillTool,
  processRestartTool,
  processListTool,
];
