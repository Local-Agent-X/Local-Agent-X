// The Docker sandbox for the bash tool: whether a Docker daemon answers, and
// one throwaway `docker run` per command under the fixed security flags below.
// Callers reach it through the sandbox facade (index.ts).

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLogger } from "../logger.js";
import type { SandboxConfig } from "./types.js";
import { validateSandboxConfig } from "./validate.js";
import { resolveTrustedExecutable } from "./trusted-executable.js";
const logger = createLogger("sandbox");

/**
 * Container Sandbox for Shell Execution
 *
 * When enabled, shell commands run inside a Docker container instead of
 * directly on the host. This is the strongest isolation boundary — even
 * if the LLM is fully compromised, damage is contained to the container.
 *
 * Modes include the guarded default, explicit unconfined host execution,
 * stricter native seatbelt/bwrap profiles, and Docker confinement. This
 * section documents the Docker implementation specifically.
 *
 * The container:
 * - Has workspace mounted read-write at /workspace
 * - Has no network access by default (--network=none)
 * - Drops all capabilities (--cap-drop=ALL)
 * - Has no access to host filesystem outside workspace
 * - Has a 2-minute timeout
 * - Uses a lightweight Alpine image
 */

// Default workspace lives under the OS temp dir, NOT inside the repo.
// validateSandboxConfig rejects any workspacePath inside LAX_REPO_ROOT
// (so the agent can't bind-mount its own source into the container);
// the previous default of "./workspace" resolved to cwd()+"/workspace",
// which tripped that rule and made docker-mode bash always return
// "Sandbox config rejected" with no caller override. The os.tmpdir()
// location is outside the repo, outside ~/.lax (also denied), and is on
// Docker Desktop's default file-sharing paths across platforms.
const DEFAULT_WORKSPACE_PATH = join(tmpdir(), "lax-sandbox-workspace");

/**
 * The folder a chat's sandboxed commands run in (mounted as /workspace): one
 * per chat, under the default. One folder for every chat let a chat, a
 * scheduled job and a delegated agent read, overwrite and delete each other's
 * files (2026-12-18). Named by a hash, so no chat id reaches a path.
 */
export function sandboxWorkspaceFor(sessionId: string | undefined): string {
  const key = createHash("sha256").update(sessionId || "no-chat").digest("hex").slice(0, 16);
  return join(DEFAULT_WORKSPACE_PATH, key);
}

/** What execInSandbox runs with when the caller overrides nothing (the shell
 *  tool overrides only the workspace, per chat). Exported so its validity is
 *  testable without starting Docker. */
export const DOCKER_SHELL_DEFAULTS: Readonly<SandboxConfig> = {
  mode: "host",
  image: "node:22-alpine",
  workspacePath: DEFAULT_WORKSPACE_PATH,
  networkEnabled: false,
  extraMounts: [],
  memoryLimit: "512m",
};

/**
 * The docker client to run: on Linux, where the agent's own cage leaves user
 * directories on PATH writable, only a copy this user cannot overwrite
 * (trusted-executable.ts); elsewhere the name, resolved by the OS.
 */
export function dockerExecutable(): string | null {
  if (process.platform !== "linux") return "docker";
  const { path, rejected } = resolveTrustedExecutable("docker");
  if (rejected.length > 0) {
    logger.warn(`[sandbox] ignoring docker at ${rejected.join(", ")}: writable by this user, so not a cage${path ? ` — using ${path}` : ""}`);
  }
  return path;
}

/** Check if Docker is available */
export function isDockerAvailable(): boolean {
  const docker = dockerExecutable();
  if (!docker) return false;
  try {
    execFileSync(docker, ["info"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const DOCKER_PROBE_TTL_MS = 10_000;
let probe: { at: number; answer: Promise<boolean> } | undefined;

function dockerInfo(docker: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(docker, ["info"], { timeout: 5000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Whether Docker is available, for a request handler. isDockerAvailable runs
 * `docker info` and waits for it on the server's one thread: half a second
 * when Docker answers and up to five when it hangs, on pages that ask every
 * few seconds. This asks without holding the thread, and one answer serves
 * every caller for ten seconds.
 */
export function probeDockerAvailable(deps: {
  now?: () => number;
  executable?: () => string | null;
  info?: (docker: string) => Promise<void>;
} = {}): Promise<boolean> {
  const now = (deps.now ?? Date.now)();
  if (probe && now - probe.at < DOCKER_PROBE_TTL_MS) return probe.answer;
  const docker = (deps.executable ?? dockerExecutable)();
  const answer = docker ? (deps.info ?? dockerInfo)(docker).then(() => true, () => false) : Promise.resolve(false);
  probe = { at: now, answer };
  return answer;
}

/** Test seam: forget the last answer. */
export function _resetDockerProbeForTest(): void {
  probe = undefined;
}

/**
 * Execute a command in a Docker container sandbox.
 * Returns { stdout, stderr, exitCode }.
 */
export function execInSandbox(
  command: string,
  config: Partial<SandboxConfig> = {}
): { stdout: string; stderr: string; exitCode: number } {
  const cfg = { ...DOCKER_SHELL_DEFAULTS, ...config };

  const validation = validateSandboxConfig(cfg);
  if (!validation.ok) {
    logger.warn(`[sandbox] Config rejected: ${validation.reason}`);
    return { stdout: "", stderr: `Sandbox config rejected: ${validation.reason}`, exitCode: 1 };
  }

  // docker -v auto-creates a missing source as a root-owned directory;
  // pre-create as the running user so subsequent host-side reads/writes
  // by the agent don't hit a permission wall.
  try { mkdirSync(cfg.workspacePath, { recursive: true }); } catch { /* best-effort */ }

  // ─── Non-negotiable security defaults ─────────────────────────────────────
  // The following docker flags are NOT user-configurable and must not be
  // exposed via SandboxConfig. Adding a knob here (e.g., "allowCapabilities",
  // "writableRoot", "privileged") is what gets sandboxes broken in production.
  // If you think you need to weaken one of these, the answer is almost always
  // "use a different image" or "run on the host" — not "loosen the cage".
  // ──────────────────────────────────────────────────────────────────────────
  const args: string[] = [
    "docker", "run",
    "--rm",                              // Remove container after execution
    "--cap-drop=ALL",                    // Drop all Linux capabilities
    "--security-opt=no-new-privileges",  // Prevent privilege escalation
    `--memory=${cfg.memoryLimit}`,       // Memory limit
    "--pids-limit=100",                  // Process limit
    "--read-only",                       // Read-only root filesystem
    "--tmpfs=/tmp:rw,noexec,nosuid,size=64m", // Writable /tmp
  ];

  // Network
  if (!cfg.networkEnabled) {
    args.push("--network=none");
  }

  // Mount workspace
  args.push(`-v`, `${cfg.workspacePath}:/workspace:rw`);
  args.push(`-w`, `/workspace`);

  // Extra read-only mounts
  for (const mount of cfg.extraMounts) {
    args.push(`-v`, `${mount}:ro`);
  }

  // Image and command
  args.push(cfg.image);
  args.push("/bin/sh", "-c", command);

  try {
    const [, ...cmdArgs] = args;
    const cmd = dockerExecutable();
    if (!cmd) throw new Error("docker is not available from a location this user cannot write");
    const stdout = execFileSync(cmd, cmdArgs, {
      encoding: "utf-8",
      timeout: 120_000,
      maxBuffer: 1024 * 1024 * 10,
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (e) {
    const error = e as { stdout?: string; stderr?: string; status?: number; message: string };
    return {
      stdout: error.stdout || "",
      stderr: error.stderr || error.message,
      exitCode: error.status || 1,
    };
  }
}
