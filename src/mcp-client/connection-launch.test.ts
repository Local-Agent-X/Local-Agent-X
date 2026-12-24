// What a real connect() launches for a local server: whether anything is
// spawned, caged or on the host, and with which env. The approval and env
// helpers have their own tests (connection.test.ts); these fail when connect()
// does not follow them.
//
// No process can start here: every way node:child_process has of starting one
// is stood in, and any but spawn throws.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __setMcpSandboxBackendForTests, MCPConnection } from "./connection.js";
import type { MCPStdioServerConfig } from "./types.js";

const spawnMock = vi.hoisted(() => vi.fn());
const bwrapMock = vi.hoisted(() => vi.fn((cmd: string, args: string[]) => ({ cmd: "/trusted/bwrap", args: ["--guarded", cmd, ...args] })));
const seatbeltMock = vi.hoisted(() => vi.fn((cmd: string, args: string[]) => ({ cmd: "/usr/bin/sandbox-exec", args: ["-p", "profile", cmd, ...args] })));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const refuse = () => { throw new Error("this test starts no process"); };
  return { ...actual, spawn: spawnMock, spawnSync: refuse, exec: refuse, execSync: refuse, execFile: refuse, execFileSync: refuse, fork: refuse };
});
vi.mock("../sandbox/bwrap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox/bwrap.js")>();
  return { ...actual, wrapForBwrap: bwrapMock };
});
vi.mock("../sandbox/seatbelt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox/seatbelt.js")>();
  return { ...actual, wrapForSeatbelt: seatbeltMock };
});
vi.mock("../process-tree-kill.js", () => ({ killProcessTree: vi.fn(), killProcessGroup: vi.fn() }));
// The real modules would start a proxy from a unit test.
vi.mock("../tools/shell-proxy-env.js", () => ({ shellProxyEnv: async () => ({ HTTP_PROXY: "http://lax:t@127.0.0.1:60090" }) }));
vi.mock("../net/shell-egress-proxy.js", () => ({ currentShellEgressBridge: () => null }));

/** Credential-shaped: the child env strip removes it unless its value came from the vault. */
const TOKEN_KEY = "EXAMPLE_SERVICE_TOKEN";
const TOKEN_VALUE = "made-up-token-value";
const INHERITED_KEY = "ANTHROPIC_API_KEY";

let tempDir: string;
let dataDir: string;
let binPath: string;

/** A child whose stdin takes nothing, so connect() rejects at the handshake, after the spawn. */
function deafChild(): EventEmitter {
  const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => {} });
  return Object.assign(new EventEmitter(), {
    stdout: stream(),
    stderr: stream(),
    stdin: Object.assign(new EventEmitter(), { writable: false, write: () => {} }),
    killed: false,
    pid: 12345,
  });
}

/** Runs connect() to its end and returns the reason it rejected with. */
async function connectFailure(entry: Partial<MCPStdioServerConfig>, opts: { approved: boolean; vaultKeys?: string[] }): Promise<string> {
  const config: MCPStdioServerConfig = { command: binPath, args: ["--foo"], ...entry };
  const conn = new MCPConnection("mock-srv", config, opts.vaultKeys ?? [], opts.approved, config, dataDir);
  return conn.connect().then(() => "connected", (e: Error) => e.message);
}

function spawnedEnv(): Record<string, string> {
  expect(spawnMock).toHaveBeenCalledTimes(1);
  return spawnMock.mock.calls[0][2].env;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-mcp-launch-test-"));
  dataDir = join(tempDir, ".lax");
  mkdirSync(dataDir);
  binPath = join(tempDir, process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp");
  writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("LAX_DATA_DIR", dataDir);
  vi.stubEnv("HOME", tempDir);
  vi.stubEnv("USERPROFILE", tempDir);
  vi.stubEnv("LAX_MCP_STRICT_TRUST", undefined);
  vi.stubEnv("LAX_MCP_RETRUST", undefined);
  spawnMock.mockReset();
  spawnMock.mockImplementation(deafChild);
  bwrapMock.mockClear();
  seatbeltMock.mockClear();
});

afterEach(() => {
  __setMcpSandboxBackendForTests(undefined);
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("MCPConnection.connect — who may run on the host", () => {
  it.each([null, "bwrap", "seatbelt"] as const)("starts nothing for a trusted entry nobody approved (sandbox: %s)", async (backend) => {
    __setMcpSandboxBackendForTests(backend);

    const failure = await connectFailure({ executionMode: "trusted" }, { approved: false });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(failure).toMatch(/requested execution is not authorized/);
  });

  it.each([null, "bwrap", "seatbelt"] as const)("runs the same entry on the host, uncaged, once it is approved (sandbox: %s)", async (backend) => {
    __setMcpSandboxBackendForTests(backend);

    const failure = await connectFailure({ executionMode: "trusted" }, { approved: true });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(binPath, ["--foo"], expect.objectContaining({ shell: false }));
    expect(bwrapMock).not.toHaveBeenCalled();
    expect(seatbeltMock).not.toHaveBeenCalled();
    expect(failure).toMatch(/not connected/);
  });

  it.each([
    { backend: "bwrap", command: "/trusted/bwrap", wrapperArgs: ["--guarded"] },
    { backend: "seatbelt", command: "/usr/bin/sandbox-exec", wrapperArgs: ["-p", "profile"] },
  ] as const)("runs an unapproved entry with no execution mode inside $backend", async ({ backend, command, wrapperArgs }) => {
    __setMcpSandboxBackendForTests(backend);

    const failure = await connectFailure({}, { approved: false });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(command, [...wrapperArgs, binPath, "--foo"], expect.objectContaining({ shell: false }));
    expect(failure).toMatch(/not connected/);
  });

  it("starts nothing for that entry where there is no sandbox", async () => {
    __setMcpSandboxBackendForTests(null);

    const failure = await connectFailure({}, { approved: false });

    expect(spawnMock).not.toHaveBeenCalled();
    expect(failure).toMatch(/requested execution is not authorized/);
  });
});

describe("MCPConnection.connect — credentials in the child's env", () => {
  const lanes = [
    { lane: "on the host", backend: null, entry: { executionMode: "trusted" }, approved: true },
    { lane: "sandboxed", backend: "bwrap", entry: {}, approved: false },
  ] as const;

  it.each(lanes)("hands a server its token from the vault ($lane)", async ({ backend, entry, approved }) => {
    __setMcpSandboxBackendForTests(backend);
    vi.stubEnv(INHERITED_KEY, "made-up-host-value");

    await connectFailure({ ...entry, env: { [TOKEN_KEY]: TOKEN_VALUE, SERVER_MODE: "fast" } }, { approved, vaultKeys: [TOKEN_KEY] });

    const env = spawnedEnv();
    expect(env).toMatchObject({ [TOKEN_KEY]: TOKEN_VALUE, SERVER_MODE: "fast" });
    expect(env).not.toHaveProperty(INHERITED_KEY);
  });

  it.each(lanes)("strips the same token when it did not come from the vault ($lane)", async ({ backend, entry, approved }) => {
    __setMcpSandboxBackendForTests(backend);
    vi.stubEnv(INHERITED_KEY, "made-up-host-value");

    await connectFailure({ ...entry, env: { [TOKEN_KEY]: TOKEN_VALUE, SERVER_MODE: "fast" } }, { approved });

    const env = spawnedEnv();
    expect(env).toMatchObject({ SERVER_MODE: "fast" });
    expect(env).not.toHaveProperty(TOKEN_KEY);
    expect(env).not.toHaveProperty(INHERITED_KEY);
  });
});
