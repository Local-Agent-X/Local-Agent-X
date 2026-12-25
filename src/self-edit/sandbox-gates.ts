/**
 * Self-edit sandbox gates — build, bind, smoke. (The surgeon spawner lives in
 * surgeon.ts.)
 *
 * Split from sandbox.ts, which runs the three gates and merges on a pass.
 * All exports here are called only from sandbox.ts.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getWorktreePath, getMergeDeltaFiles, isolateNodeModules, changedFilesTouchDeps, stoppedWithoutFinishing } from "../agency/worktree.js";
import { killProcessTree } from "../process-tree-kill.js";
import { runSmokeAssertions } from "./smoke-suite.js";
import { buildToolchainEnv } from "../desktop-contract/child-env-policy.js";
import { buildSelfEditChildEnv } from "./child-env.js";
import { SCRIPTED_MODEL_SETTINGS, SCRIPTED_REPLY, startScriptedModel } from "./scripted-model.js";
import { getLaxDir } from "../lax-data-dir.js";
import { readSseEvents } from "../mcp-client/sse-parse.js";
import type { ServerEvent } from "../types.js";

import { createLogger } from "../logger.js";
const logger = createLogger("self-edit.sandbox-gates");

// ── Config ─────────────────────────────────────────────────────────────────

// A ceiling for a hung command, not a speed target. An update's build:runtime
// took 125 s on a quiet 4-core, 7.4 GB Ryzen 3 and went past 5 min while the
// server was still starting (2026-12-05): the gate killed a build that was
// working and rejected a good update.
export const BUILD_TIMEOUT_MS = 10 * 60_000;
// The probe boots the COMPILED server (npm start) in a fresh data dir, which
// on this machine takes ~46s warm. 60s left almost no margin — a known-good
// edit bound at 46s and a slightly slower boot (AV scan, cold FS, disk
// contention) timed out at 60s and stranded a passing edit. The poll loop
// early-exits the instant the probe process crashes (proc.exitCode !== null),
// so a higher ceiling only buys margin for slow boots — it never masks a real
// failure. 150s is comfortably under the build gate's ceiling.
export const BIND_TIMEOUT_MS = 150_000;
// Covers a whole turn on a server that has only just bound: the scripted model
// answers at once, but a slow machine is still loading what a first turn needs.
export const SMOKE_TIMEOUT_MS = 120_000;

export interface GateResult {
  ok: boolean;
  /** Skipped if a previous gate failed. */
  skipped: boolean;
  durationMs: number;
  detail: string;
}

export const SKIPPED_GATE: GateResult = { ok: false, skipped: true, durationMs: 0, detail: "skipped (earlier gate failed)" };

// ── Gate 0: deps ─────────────────────────────────────────────────────────────
//
// Lazy isolation. If the self_edit didn't touch a dependency manifest, the
// shared node_modules junction is harmless and we skip (skipped = passed-by-
// not-applying). If deps DID change, installing through the junction would
// corrupt the parent repo's real node_modules — so we drop the junction
// (isolateNodeModules) and run a real `npm ci` in an isolated dir. A failing
// install blocks the merge.

export interface GateRun {
  ok: boolean; durationMs: number; stdout: string; stderr: string;
  /** Stopped at BUILD_TIMEOUT_MS while still running: no verdict on the code. */
  timedOut?: boolean;
}


/**
 * What a failed gate command says, ending with its last output, where npm and
 * tsc put the error (tsc writes its errors to stdout, npm its summary to
 * stderr, so both are kept). A command stopped at the ceiling says so: the
 * kill leaves no error, and its output alone read as a failed build.
 */
export function gateFailureDetail(r: GateRun, what: string): string {
  const out = `${r.stdout}\n${r.stderr}`.trim();
  const tail = out ? out.slice(-1500) : `${what} failed (no output)`;
  if (!r.timedOut) return tail;
  return `${tail}\n${stoppedWithoutFinishing(what, BUILD_TIMEOUT_MS)}`;
}

async function runGateCommand(name: string, args: string[], signal: AbortSignal | undefined, env: NodeJS.ProcessEnv): Promise<GateRun> {
  const cwd = getWorktreePath(name);
  if (!cwd) return { ok: false, durationMs: 0, stdout: "", stderr: "worktree path not found" };
  return runGateCommandAt(cwd, args, signal, env);
}

/** An npm command in `cwd` that never holds the event loop, for the update
 *  paths' installs (`ci` in a candidate, `install` on the live tree). An
 *  install runs the scripts of every package it brings in, whoever published
 *  the update, so it gets the build tools' environment and no credential. */
export function runNpmAt(cwd: string, args: string[]): Promise<GateRun> {
  return runGateCommandAt(cwd, args, undefined, buildToolchainEnv());
}

/** The ONE npm-gate runner. Registered worktrees resolve their path first
 *  (runGateCommand); candidate trees that aren't registered pass `cwd` here. */
function runGateCommandAt(cwd: string, args: string[], signal: AbortSignal | undefined, env: NodeJS.ProcessEnv): Promise<GateRun> {
  const start = Date.now();
  return new Promise((resolveRun) => {
    const child = spawn("npm", args, { cwd, env, windowsHide: true, shell: process.platform === "win32", stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolveRun({ ok: ok && !timedOut, durationMs: Date.now() - start, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    };
    const abort = () => { killProcessTree(child, "SIGKILL"); };
    const timer = setTimeout(() => { timedOut = true; abort(); }, BUILD_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => { stdout = (stdout + chunk).slice(-10 * 1024 * 1024); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk).slice(-10 * 1024 * 1024); });
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0 && !signal?.aborted));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export async function gateDeps(name: string, signal?: AbortSignal): Promise<GateResult> {
  // Merge delta (committed + uncommitted), not just the working tree: a
  // committed package.json change must still trigger the isolated install,
  // or a self_edit could commit a malicious dependency that the working-tree
  // check never sees but the merge ships to main.
  const changed = await getMergeDeltaFiles(name);
  if (!changedFilesTouchDeps(changed)) {
    return { ok: true, skipped: true, durationMs: 0, detail: "no dependency changes" };
  }
  const isolate = await isolateNodeModules(name);
  if (!isolate.ok) {
    return { ok: false, skipped: false, durationMs: 0, detail: isolate.detail };
  }
  // Scrubbed env: `npm ci` runs lifecycle scripts (the root's and every
  // dependency's) from a manifest the untrusted self_edit child just changed.
  // An install needs the registry, not the server's credentials; npm still
  // reads its registry/proxy/auth config from ~/.npmrc via the home dir vars
  // the scrub keeps.
  const r = await runGateCommand(name, ["ci"], signal, buildToolchainEnv());
  return {
    ok: r.ok,
    skipped: false,
    durationMs: r.durationMs,
    detail: r.ok ? "isolated npm ci passed" : gateFailureDetail(r, "npm ci"),
  };
}

// ── Gate 1: build ──────────────────────────────────────────────────────────

/** Shared verdict shaping so the worktree and path forms can't drift apart. */
function buildVerdict(r: GateRun): GateResult {
  return {
    ok: r.ok,
    skipped: false,
    durationMs: r.durationMs,
    detail: r.ok ? "build passed" : gateFailureDetail(r, "build"),
  };
}

/**
 * Which build a gate runs. A self_edit runs the full `build`: its static checks
 * (size caps, doc paths, tool registration...) judge code written on this
 * machine. An update runs `build:runtime`, the compile only: the same checks
 * already passed in CI before the commit reached origin, and running them again
 * was half of every update's wait (2026-11-15: 23 s of a 48 s build).
 */
export type BuildScript = "build" | "build:runtime";

export async function gateBuild(name: string, signal?: AbortSignal, script: BuildScript = "build"): Promise<GateResult> {
  // Scrubbed env: `npm run build` runs the worktree's build scripts (authored
  // by the untrusted self_edit child). It needs no credentials — strip them so
  // a malicious build script can't read+exfil the server's secrets.
  return buildVerdict(await runGateCommand(name, ["run", script], signal, buildToolchainEnv()));
}

/**
 * Path-based build gate for candidate trees that aren't registered worktrees —
 * the update pipeline's extracted-tarball dir. Same command, same scrubbed env,
 * and now the same runner and the same verdict as {@link gateBuild}: one build
 * gate, not two implementations that can drift.
 */
export async function gateBuildAtAsync(dir: string, signal?: AbortSignal, script: BuildScript = "build"): Promise<GateResult> {
  return buildVerdict(await runGateCommandAt(dir, ["run", script], signal, buildToolchainEnv()));
}

// The provider loop reads this one canonical credential path when the probe
// starts. The path is inherited in the probe environment; credential bytes and
// key material are never copied into the fresh data dir or candidate tree.
const PROVIDER_TOKEN_FILE: Record<string, string> = {
  anthropic: "anthropic-auth.json",
  xai: "xai-auth.json",
  openai: "auth.json",
  codex: "auth.json",
};

/**
 * Seed a fresh data dir so a LAX booted on it runs on `provider`, reading that
 * provider's credential in place: writes settings.json {provider} and returns
 * the canonical credential path. For the evals (eval/op-outcomes,
 * eval/hybrid-build), which measure a real model on trusted code. The gates'
 * trial server runs on the scripted model and is given no credential.
 */
export function seedProbeProvider(
  dataDir: string,
  provider: string,
): { credentialPath?: string; unavailable?: string } {
  try {
    writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ provider }), { mode: 0o600 });
  } catch (e) { logger.warn(`[self-edit.bind] could not seed probe settings: ${(e as Error).message}`); }
  const tokenFile = PROVIDER_TOKEN_FILE[provider];
  if (!tokenFile) return {};
  const credentialPath = resolve(getLaxDir(), tokenFile);
  if (existsSync(credentialPath)) return { credentialPath };
  return { unavailable: `canonical ${tokenFile} is unavailable; probe requires an environment credential` };
}

// ── Gate 2: bind ───────────────────────────────────────────────────────────
//
// Spawns the worktree's server on a probe port and waits up to BIND_TIMEOUT_MS
// for the port to bind. Returns the spawned process so the caller can keep
// it alive for the smoke gate (and kill it in the finally).

export async function gateBind(name: string, port: number, authToken: string, signal?: AbortSignal): Promise<{ result: GateResult; proc: ChildProcess | null; dataDir: string | null }> {
  const wt = getWorktreePath(name);
  if (!wt) {
    return { result: { ok: false, skipped: false, durationMs: 0, detail: "worktree path not found" }, proc: null, dataDir: null };
  }
  return gateBindAt(wt, port, authToken, signal);
}

/** Path-based bind gate — boots the candidate tree at `wt` directly. */
export async function gateBindAt(wt: string, port: number, authToken: string, signal?: AbortSignal): Promise<{ result: GateResult; proc: ChildProcess | null; dataDir: string | null }> {
  const start = Date.now();
  // Disposable data dir — the probe boots a real server, so without this it
  // would point LAX_DATA_DIR at the user's REAL state (live SQLite, memory,
  // secrets) and a smoke test could mutate it. A fresh temp dir isolates the
  // probe; the caller removes it in its finally. We still pass the parent's
  // LAX_AUTH_TOKEN so the fresh data dir adopts the same token (config.ts
  // applies the env override before its generate-if-empty branch) and the
  // smoke gate can authenticate POST /api/chat.
  //
  // LAX_INTEGRITY_WARN_ONLY=1 — downgrade enforceStartupIntegrity() to a
  // non-fatal warning in the probe instead of a hard skip. The probe is
  // short-lived (a few seconds, just verifies port bind + auth route), so a
  // dropped/AV-quarantined arikernel file shouldn't kill it (exit 2) and
  // block an unrelated self_edit — but unlike a full skip, the missing file
  // is still logged as a warning so it stays visible. The REAL server boot
  // (parent process) still enforces integrity normally.
  const model = await startScriptedModel();
  const dataDir = mkdtempSync(join(tmpdir(), "lax-probe-"));
  // The probe talks to the scripted model, whatever provider the user is on
  // (scripted-model.ts), for as long as the probe lives.
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify(SCRIPTED_MODEL_SETTINGS), { mode: 0o600 });
  // Boot the COMPILED build (`npm start` → node dist/index.js), not
  // `dev:nowatch` (tsx). The build gate just produced dist/; tsx would instead
  // cold-recompile the whole codebase from scratch (esbuild caches per project
  // path, and each worktree is a new path), which on a large tree blows past
  // BIND_TIMEOUT_MS and fails the gate for slow boot rather than real breakage.
  // dist boots in seconds and is the exact artifact `npm start` ships.
  //
  // Scrubbed env: the probe BOOTS the full app from the worktree — code the
  // untrusted self_edit child wrote — so it's the richest exfil runtime (agent
  // loop, fetch, the lot). It gets no provider's credential either: the local
  // provider it runs on has none. The explicit LAX_* overrides below are
  // layered on top.
  const proc = spawn("npm", ["start"], {
    cwd: wt,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
    // LAX_SELF_EDIT_PROBE=1 — tells the booting probe it's running from a
    // worktree INSIDE %TEMP%/lax-worktrees, so it must NOT run the orphan
    // worktree sweep (which would unlink the node_modules junction it's
    // currently booting on and kill itself mid-boot).
    // LAX_PROBE_PARENT_PID lets the probe self-terminate if THIS process (the
    // gate-runner) dies before killProbe runs — otherwise the orphan lives
    // forever (Windows never reaps it). See src/probe-self-destruct.ts.
    env: {
      ...buildSelfEditChildEnv(process.env, SCRIPTED_MODEL_SETTINGS.provider),
      ...model.env,
      LAX_PORT: String(port), LAX_DISABLE_BACKGROUND_JOBS: "1", LAX_DATA_DIR: dataDir,
      LAX_AUTH_TOKEN: authToken, LAX_INTEGRITY_WARN_ONLY: "1", LAX_SELF_EDIT_PROBE: "1",
      LAX_PROBE_PARENT_PID: String(process.pid),
    },
  });

  proc.once("exit", () => model.close());
  proc.once("error", () => model.close());

  let probeStdout = "";
  let probeStderr = "";
  proc.stdout?.on("data", (c: Buffer) => { probeStdout += c.toString(); if (probeStdout.length > 8000) probeStdout = probeStdout.slice(-8000); });
  proc.stderr?.on("data", (c: Buffer) => { probeStderr += c.toString(); if (probeStderr.length > 8000) probeStderr = probeStderr.slice(-8000); });

  const deadline = Date.now() + BIND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await killProbe(proc);
      return { result: { ok: false, skipped: false, durationMs: Date.now() - start, detail: "aborted" }, proc: null, dataDir };
    }
    if (hasExited(proc)) {
      return {
        result: {
          ok: false, skipped: false, durationMs: Date.now() - start,
          detail: `probe exited (code ${proc.exitCode ?? proc.signalCode}) before binding\nstdout: ${probeStdout.slice(-800)}\nstderr: ${probeStderr.slice(-800)}`,
        },
        proc: null,
        dataDir,
      };
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/auth/status`, { signal: AbortSignal.timeout(1000) });
      // 200 = bound and answering; 401 = bound and rejecting auth — both prove bind success
      if (r.status === 200 || r.status === 401) {
        return { result: { ok: true, skipped: false, durationMs: Date.now() - start, detail: `bound on port ${port}` }, proc, dataDir };
      }
    } catch { /* not yet bound */ }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  await killProbe(proc);
  return {
    result: {
      ok: false, skipped: false, durationMs: Date.now() - start,
      detail: `did not bind on port ${port} within ${BIND_TIMEOUT_MS / 1000}s\nstdout: ${probeStdout.slice(-800)}\nstderr: ${probeStderr.slice(-800)}`,
    },
    proc: null,
    dataDir,
  };
}

// ── Gate 3: smoke ──────────────────────────────────────────────────────────
//
// POST /api/chat to the probe instance with a tiny ping, and read its event
// stream until the scripted model's reply (scripted-model.ts) is in it. The
// route sends its 200 before the turn starts, so neither the status nor the
// bytes prove the agent loop ran: a crashed turn arrives as an `error` event,
// and a hung one still sends a heartbeat. Only the model's own words pass, so
// a failure here is the candidate's code and never the user's sign-in.

/** What the chat stream proved: that the model's reply came through, or what
 *  the chat said and which error the turn reported instead. */
type ChatProof = { replied: true } | { replied: false; said: string; error: string | null };

/** The assistant's streamed words in one event, or null. After an error, a `replace` is
 *  the chat re-sending the error line it already shows, not a reply. */
function assistantWords(event: ServerEvent, afterError: boolean): string | null {
  if (event.type !== "stream") return null;
  const words = "delta" in event ? event.delta : afterError ? "" : event.text;
  return typeof words === "string" && words.trim() ? words : null;
}

async function readAssistantReply(body: ReadableStream<Uint8Array>): Promise<ChatProof> {
  // Loaded here: tools/ registers self_edit, so a static import would be a cycle.
  const { closingAnswerOf } = await import("../tools/wrap-up.js");
  let error: string | null = null;
  let said = "";
  for await (const { data } of readSseEvents(body)) {
    let event: ServerEvent | null;
    try { event = JSON.parse(data) as ServerEvent | null; } catch { continue; }
    if (!event || typeof event !== "object") continue;
    // A turn that answered only in wrap_up's recap streams no text of its own.
    const reply = assistantWords(event, error !== null) ?? closingAnswerOf(event);
    if (reply) said += reply;
    if (said.includes(SCRIPTED_REPLY)) return { replied: true };
    if (event.type === "error") error = String(event.message);
    if (event.type === "done") break;
  }
  return { replied: false, said, error };
}

export async function gateSmoke(port: number, authToken: string, signal?: AbortSignal): Promise<GateResult> {
  const start = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      // The chat route itself must answer: whatever page a redirect leads to is not it.
      redirect: "manual",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${authToken}` },
      body: JSON.stringify({ message: "ping", sessionId: "selfedit-smoke" }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(SMOKE_TIMEOUT_MS)]) : AbortSignal.timeout(SMOKE_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      const body = await res.text().catch(() => "");
      return { ok: false, skipped: false, durationMs: Date.now() - start, detail: `chat returned ${res.status}: ${body.slice(0, 600)}` };
    }
    const proof: ChatProof = res.body ? await readAssistantReply(res.body) : { replied: false, said: "", error: null };
    if (!proof.replied) {
      const why = proof.error !== null
        ? `the turn failed instead of replying: ${proof.error.slice(0, 600)}`
        : proof.said
          ? `the chat did not carry the model's reply, only: ${proof.said.slice(0, 600)}`
          : "its reply was empty: the stream ended without a word from the assistant";
      return { ok: false, skipped: false, durationMs: Date.now() - start, detail: `chat returned 200 but ${why}` };
    }
    const suite = await runSmokeAssertions(port, authToken, signal);
    if (!suite.ok) {
      return { ok: false, skipped: false, durationMs: Date.now() - start, detail: `chat ok but ${suite.detail}` };
    }
    return { ok: true, skipped: false, durationMs: Date.now() - start, detail: `chat replied + ${suite.detail}` };
  } catch (e) {
    return { ok: false, skipped: false, durationMs: Date.now() - start, detail: `smoke test threw: ${(e as Error).message}` };
  }
}

// The surgeon spawner (claude / codex / grok, picked from the active provider)
// lives in surgeon.ts — runSurgeon(). The sandbox calls it directly.

// ── Probe process cleanup helper ───────────────────────────────────────────

/** A process ended by a signal has no exit code, only the signal's name. */
function hasExited(proc: ChildProcess): boolean {
  return typeof proc.exitCode === "number" || typeof proc.signalCode === "string";
}

/** How long a killed probe gets to report its exit before the caller goes on. */
export const PROBE_EXIT_WAIT_MS = 10_000;

/** Kills the probe and waits for it to go, never longer than
 *  PROBE_EXIT_WAIT_MS: the caller holds the machine-wide update lock, and a
 *  process stuck in the kernel never reports an exit. A probe that outlives
 *  the wait still ends itself with this process (src/probe-self-destruct.ts). */
export async function killProbe(proc: ChildProcess | null): Promise<void> {
  if (!proc || hasExited(proc)) return;
  let giveUp: NodeJS.Timeout | undefined;
  const exited = new Promise<true>((resolveExit) => proc.once("exit", () => resolveExit(true)));
  const waitedEnough = new Promise<false>((resolveWait) => {
    giveUp = setTimeout(() => resolveWait(false), PROBE_EXIT_WAIT_MS);
  });
  killProcessTree(proc, "SIGKILL");
  if (!await Promise.race([exited, waitedEnough])) {
    logger.warn(`[self-edit] probe ${proc.pid ?? "(no pid)"} did not exit within ${PROBE_EXIT_WAIT_MS / 1000}s of being killed; going on without it`);
  }
  clearTimeout(giveUp);
}
