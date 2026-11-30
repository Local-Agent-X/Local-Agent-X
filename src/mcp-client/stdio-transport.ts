import { spawn, type ChildProcess } from "node:child_process";

import { createLogger } from "../logger.js";
import { wrapForSeatbelt } from "../sandbox/seatbelt.js";
import { wrapForBwrap } from "../sandbox/bwrap.js";
import { currentShellEgressBridge } from "../net/shell-egress-proxy.js";
import { shellProxyEnv } from "../tools/shell-proxy-env.js";
import { killProcessGroup, killProcessTree } from "../process-tree-kill.js";
import type { MCPJsonRpcMessage, MCPSandboxBackend, MCPTransport } from "./types.js";
import { buildMcpChildEnv } from "./child-env.js";
import { buildWindowsMcpSpawn } from "./windows-spawn.js";

const logger = createLogger("mcp-client");

/** What the trust gate (connection.ts) decided this server may run as. */
export interface MCPStdioLaunch {
  serverName: string;
  /** The absolute path the integrity check hashed. */
  resolvedPath: string;
  args: string[];
  configEnv?: Record<string, string>;
  /** Uppercase env-key names whose value came from a vault ${secret:...}. */
  exemptEnvKeys: ReadonlySet<string>;
  /** The cage to run under, or null for trusted host execution. */
  sandbox: MCPSandboxBackend | null;
}

interface SpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  proxyEnv: Record<string, string>;
}

/**
 * An MCP server as a child process speaking newline-delimited JSON-RPC on
 * stdin/stdout: the spawn, its cage, and the process-tree cleanup.
 */
export class MCPStdioTransport implements MCPTransport {
  onMessage: ((message: MCPJsonRpcMessage) => void) | null = null;
  onClose: ((error: Error) => void) | null = null;
  private proc: ChildProcess | null = null;
  private cleanupProc: ChildProcess | null = null;
  private cleanupPid: number | null = null;
  private buffer = "";

  constructor(private readonly launch: MCPStdioLaunch) {}

  async start(): Promise<void> {
    // Spawn the resolved absolute path the integrity check hashed, NOT the
    // bare command name. If we re-pass the configured command, Node (and on
    // Windows the cmd.exe shim) does its own PATH lookup, which can resolve
    // to a different binary than the one we just trusted (TOCTOU: PATH races,
    // evil-twin binaries appearing between hash and spawn). The trust store
    // advertises "this binary matches the hash you trusted" — that property
    // only holds if we execute the exact resolved path.
    //
    // Resolve the wrapper from the host environment before building the child
    // env. In particular, config.env.PATH must never select bwrap/cmd.exe.
    //
    // The host path stays synchronous up to the spawn: nothing may run
    // between the trust decision and the exec it authorized.
    const spec = this.launch.sandbox ? await this.cagedSpawn(this.launch.sandbox) : this.hostSpawn();
    const isWin = process.platform === "win32";
    const env = { ...buildMcpChildEnv(this.launch.configEnv, this.launch.exemptEnvKeys), ...spec.proxyEnv };
    this.attach(spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      shell: false,
      detached: !isWin,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true,
    }));
  }

  get writable(): boolean {
    return Boolean(this.proc?.stdin?.writable);
  }

  /** True while the child is up and has not been killed. */
  get running(): boolean {
    return this.proc !== null && !this.proc.killed;
  }

  send(message: MCPJsonRpcMessage): void {
    this.proc?.stdin?.write(JSON.stringify(message) + "\n");
  }

  close(): void {
    if (process.platform !== "win32" && this.cleanupPid) killProcessGroup(this.cleanupPid, this.cleanupProc ?? undefined);
    else killProcessTree(this.cleanupProc);
    this.cleanupProc = null;
    this.cleanupPid = null;
    this.proc = null;
  }

  /**
   * A sandboxed MCP server gets the same cage and the same way out as an
   * agent shell: the egress proxy is its only route (the env below), and on
   * Linux its network namespace is empty except for the proxy's bridge. It
   * used to keep the host network on Linux, which made it the one caged
   * process that could reach anything.
   */
  private async cagedSpawn(backend: MCPSandboxBackend): Promise<SpawnSpec> {
    // Session-less: one server outlives and serves every session.
    const proxyEnv = await shellProxyEnv(null);
    const bridge = currentShellEgressBridge();
    const { resolvedPath, args } = this.launch;
    const wrapped = backend === "seatbelt"
      ? wrapForSeatbelt(resolvedPath, args, undefined, "guarded", true)
      : wrapForBwrap(resolvedPath, args, undefined, "guarded", { network: "namespace", ...(bridge ? { bridge } : {}) });
    return { command: wrapped.cmd, args: wrapped.args, windowsVerbatimArguments: false, proxyEnv };
  }

  private hostSpawn(): SpawnSpec {
    const { resolvedPath, args } = this.launch;
    if (process.platform !== "win32") return { command: resolvedPath, args, windowsVerbatimArguments: false, proxyEnv: {} };
    const wrapped = buildWindowsMcpSpawn(resolvedPath, args);
    return { command: wrapped.cmd, args: wrapped.args, windowsVerbatimArguments: wrapped.windowsVerbatimArguments, proxyEnv: {} };
  }

  private attach(spawned: ChildProcess): void {
    const name = this.launch.serverName;
    this.proc = spawned;
    spawned.once("error", (error) => {
      this.onClose?.(new Error(`MCP server ${name} failed to spawn: ${error.message}`));
    });
    this.cleanupProc = spawned;
    this.cleanupPid = spawned.pid ?? null;

    // A write to a server that has just exited fails with EPIPE on stdin; an
    // unlistened stream error would throw, so it closes the pipe instead.
    spawned.stdin?.on("error", (error) => {
      this.onClose?.(new Error(`MCP server ${name} stdin failed: ${error.message}`));
    });

    spawned.stdout?.setEncoding("utf-8");
    spawned.stdout?.on("data", (chunk: string) => this.receive(chunk));

    spawned.stderr?.setEncoding("utf-8");
    spawned.stderr?.on("data", (chunk: string) => {
      // MCP servers log to stderr — only show errors, not info
      const trimmed = chunk.trim();
      if (trimmed && /error|fail|crash/i.test(trimmed)) {
        logger.warn(`[mcp:${name}] ${trimmed.slice(0, 200)}`);
      }
    });

    spawned.on("exit", (code) => {
      if (code !== 0 && code !== null) {
        logger.warn(`[mcp:${name}] Process exited with code ${code}`);
      }
      if (this.proc === spawned) this.proc = null;
      this.onClose?.(new Error(`MCP server ${name} exited`));
    });
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      // A line that is not JSON is server noise on stdout, not a message.
      try {
        this.onMessage?.(JSON.parse(line) as MCPJsonRpcMessage);
      } catch {}
    }
  }
}
