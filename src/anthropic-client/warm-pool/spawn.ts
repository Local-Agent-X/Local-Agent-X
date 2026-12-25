// Spawn one long-lived `claude -p --input-format=stream-json` process and
// wire stdout/stderr/exit handlers. The pool calls this when it needs a
// fresh process; the per-turn driver (stream-prompt) only reads from the
// already-spawned process via its activeListener.
//
// Sandbox boundary: only this file imports child_process for the warm pool.
// stream-prompt.ts writes to stdin via the WarmProcess handle but never
// spawns.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import { npmAugmentedEnv } from "../cli-path.js";
import { writeMcpConfig } from "../mcp-config.js";
import { disallowedTools } from "../stream-cli/cli-args.js";
import { createLogger } from "../../logger.js";
import { maskErrorText } from "../../security/secrets/index.js";
import type { WarmPoolKey, WarmProcess } from "./types.js";
import { keyStr } from "./types.js";

const logger = createLogger("anthropic-client.warm-pool.spawn");

export interface SpawnCallbacks {
  /** Called when this process exits; pool uses it to wake waiters and
   *  drop the dead process from the pool. */
  onExit: (keyStr: string) => void;
}

/** The MCP config file's tag for one warm process. A chat has up to three
 *  warm processes per key, and one key per model or mode: named by the chat
 *  alone they shared one file, which the first to exit deleted under the
 *  others (2026-12-18). */
export function warmPoolMcpTag(sessionId: string): string {
  return `warmpool-${sessionId}-${randomUUID().slice(0, 8)}`;
}

const STDERR_KEPT = 32_768;

/** The last `chars` of what a warm process said on stderr, credentials masked:
 *  masked whole and then cut, so a key is never cut out of recognition. */
export function stderrTail(wp: Pick<WarmProcess, "stderr">, chars: number): string {
  return maskErrorText(wp.stderr).slice(-chars);
}

export function spawnWarmProcess(key: WarmPoolKey, callbacks: SpawnCallbacks): WarmProcess {
  const args = [
    "-p",
    "--model", key.model,
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--include-partial-messages",
    "--replay-user-messages",
    "--no-session-persistence",
    "--permission-mode", key.permissionMode,
    "--verbose",
    "--disallowed-tools", disallowedTools(key.permissionMode === "plan", key.providerSearch).join(","),
    ...(key.effort ? ["--effort", key.effort] : []),
  ];

  // MCP bridge wiring: required when this pool entry is bound to a chat
  // session. The bridge subprocess is spawned by the CLI itself and stays
  // alive for the lifetime of the warm process — no per-turn bridge cold
  // start. This is the bigger win for tool-using turns (saves ~600ms per
  // turn, compounds across the session).
  let mcpConfigPath: string | null = null;
  if (key.sessionId && key.laxPort && key.laxToken) {
    try {
      mcpConfigPath = writeMcpConfig({
        port: key.laxPort,
        token: key.laxToken,
        sessionId: key.sessionId,
        tag: warmPoolMcpTag(key.sessionId),
      });
      args.push("--mcp-config", mcpConfigPath);
    } catch (e) {
      logger.warn(`[warm-pool] MCP config setup failed for sess=${key.sessionId}: ${(e as Error).message}`);
      mcpConfigPath = null;
    }
  }

  const proc = spawn("claude", args, {
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32",
    env: npmAugmentedEnv(),
  }) as ChildProcessWithoutNullStreams;

  const wp: WarmProcess = {
    proc,
    key: keyStr(key),
    state: "idle",
    lastUsedAt: Date.now(),
    spawnedAt: Date.now(),
    activeListener: null,
    deathListener: null,
    buffer: "",
    stderr: "",
    mcpConfigPath,
  };

  /** Mark dead and WAKE the in-flight driver. Both exit paths must call this —
   *  see the deathListener contract in types.ts. */
  const die = (): void => {
    wp.state = "dead";
    const notify = wp.deathListener;
    wp.deathListener = null; // one-shot; a later release() must not re-fire it
    try { notify?.(); } catch { /* a throwing consumer must not break teardown */ }
  };

  proc.stderr?.on("data", (chunk: Buffer) => {
    wp.stderr += chunk.toString();
    // Kept raw, and far longer than any reader shows: masking what has arrived
    // so far would take a key's first half and let its second in unrecognized.
    if (wp.stderr.length > STDERR_KEPT * 2) wp.stderr = wp.stderr.slice(-STDERR_KEPT);
  });

  // Streaming decoder, NOT chunk.toString(): toString() decodes each pipe
  // chunk independently, so a multibyte char (emoji/CJK) split across
  // chunks becomes U+FFFD on both sides. Same pattern as stream-api.ts.
  const stdoutDecoder = new TextDecoder();
  proc.stdout?.on("data", (chunk: Buffer) => {
    wp.buffer += stdoutDecoder.decode(chunk, { stream: true });
    const lines = wp.buffer.split("\n");
    wp.buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let frame: unknown;
      try { frame = JSON.parse(line); } catch { continue; }
      if (wp.activeListener) wp.activeListener(frame);
    }
  });

  proc.on("exit", (code) => {
    if (wp.mcpConfigPath) {
      try { unlinkSync(wp.mcpConfigPath); } catch { /* already gone */ }
    }
    logger.info(`[warm-pool] process exited code=${code} key=${wp.key} age=${Math.round((Date.now() - wp.spawnedAt) / 1000)}s stderr_tail=${stderrTail(wp, 200)}`);
    die();
    callbacks.onExit(wp.key);
  });

  // ENOENT (binary missing), EACCES, and other spawn-level failures land here
  // and may fire WITHOUT a matching "exit". Previously this only set the flag:
  // no driver wake, and no onExit either, so the corpse also stayed in the pool
  // map until the next acquire tried to reuse it.
  proc.on("error", (e) => {
    logger.warn(`[warm-pool] spawn error key=${wp.key}: ${e.message}`);
    if (!wp.stderr) wp.stderr = e.message;
    die();
    callbacks.onExit(wp.key);
  });

  logger.info(`[warm-pool] spawned new process key=${wp.key}`);
  return wp;
}
