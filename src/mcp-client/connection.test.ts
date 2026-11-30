import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildMcpChildEnv, __resetMcpEnvLogState } from "./child-env.js";
import {
  __setMcpSandboxBackendForTests,
  buildWindowsMcpSpawn,
  getMcpExecutionPosture,
  MCPConnection,
  cmdQuote,
} from "./connection.js";

const spawnMock = vi.hoisted(() => vi.fn());
const killTreeMock = vi.hoisted(() => vi.fn());
const killGroupMock = vi.hoisted(() => vi.fn());
const bwrapMock = vi.hoisted(() => vi.fn((cmd: string, args: string[]) => ({ cmd: "/trusted/bwrap", args: ["--guarded", cmd, ...args] })));
const seatbeltWrapMock = vi.hoisted(() => vi.fn((cmd: string, args: string[]) => ({ cmd: "/usr/bin/sandbox-exec", args: ["-p", "profile", cmd, ...args] })));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});
vi.mock("../sandbox/bwrap.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox/bwrap.js")>();
  return { ...actual, wrapForBwrap: bwrapMock };
});
vi.mock("../sandbox/seatbelt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox/seatbelt.js")>();
  return { ...actual, wrapForSeatbelt: seatbeltWrapMock };
});
vi.mock("../process-tree-kill.js", () => ({ killProcessTree: killTreeMock, killProcessGroup: killGroupMock }));
// A sandboxed server gets the live proxy's env and bridge; the real modules
// would start a proxy from a unit test.
vi.mock("../tools/shell-proxy-env.js", () => ({ shellProxyEnv: async () => ({ HTTP_PROXY: "http://lax:t@127.0.0.1:60090", NODE_USE_ENV_PROXY: "1" }) }));
vi.mock("../net/shell-egress-proxy.js", () => ({ currentShellEgressBridge: () => null }));

// Snapshot + restore process.env around every test so a leaked variable
// from one case (e.g. a planted ANTHROPIC_API_KEY) cannot influence
// another. Vitest gives each file its own process.env reference but the
// scoping inside a single file is still our problem.

const ORIGINAL_ENV = { ...process.env };
// Capture the OS temp base up front: the per-test clearEnv() wipes TEMP/TMP,
// and on Windows os.tmpdir() reads those — calling it post-wipe yields
// "undefined\temp". On POSIX it falls back to /tmp, hence the platform gap.
const TMP_BASE = tmpdir();

function clearEnv(): void {
  for (const k of Object.keys(process.env)) {
    delete process.env[k];
  }
}

beforeEach(() => {
  clearEnv();
  __resetMcpEnvLogState();
  __setMcpSandboxBackendForTests(undefined);
});

afterEach(() => {
  clearEnv();
  Object.assign(process.env, ORIGINAL_ENV);
  __setMcpSandboxBackendForTests(undefined);
});

describe("MCP child execution posture", () => {
  it("defaults to blocked when no child sandbox is supported", () => {
    __setMcpSandboxBackendForTests(null);
    expect(getMcpExecutionPosture({})).toMatchObject({ requested: "sandboxed", effective: "blocked", trustedOnly: true });
  });

  it("allows host execution only when explicitly marked trusted", () => {
    __setMcpSandboxBackendForTests(null);
    expect(getMcpExecutionPosture({ executionMode: "trusted" }, true)).toMatchObject({ requested: "trusted", effective: "trusted" });
  });

  it("is remote for a remote server on every platform, whatever sandbox the host has", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      for (const os of ["darwin", "linux", "win32"] as const) {
        Object.defineProperty(process, "platform", { ...platform, value: os });
        // `undefined` leaves the backend unprobed: a remote server must not need it.
        for (const backend of ["seatbelt", "bwrap", null, undefined] as const) {
          __setMcpSandboxBackendForTests(backend);
          expect(getMcpExecutionPosture({ url: "https://mcp.example.com/mcp" }), `${os}/${backend}`)
            .toEqual({ requested: "remote", effective: "remote", sandboxBackend: null, trustedOnly: false });
        }
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("blocks trusted config without separate local approval", () => {
    __setMcpSandboxBackendForTests(null);
    expect(getMcpExecutionPosture({ executionMode: "trusted" })).toMatchObject({ requested: "trusted", effective: "blocked" });
  });
});

describe("buildMcpChildEnv", () => {
  it("returns only allowlisted keys from process.env when no configEnv passed", () => {
    process.env.PATH = "/usr/bin:/bin";
    process.env.HOME = "/home/test";
    process.env.RANDOM_HARMLESS_VAR = "1";
    process.env.ANTHROPIC_API_KEY = "sk-ant-leak";

    const env = buildMcpChildEnv();

    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.HOME).toBe("/home/test");
    expect(env.RANDOM_HARMLESS_VAR).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("never leaks ANTHROPIC_API_KEY even when set in process.env", () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
    process.env.PATH = "/usr/bin";

    const env = buildMcpChildEnv();

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect("ANTHROPIC_API_KEY" in env).toBe(false);
  });

  it("passes through harmless per-server grants alongside the allowlist", () => {
    process.env.PATH = "/usr/bin";

    const env = buildMcpChildEnv({ MY_SERVER_FLAG: "x", FEATURE_MODE: "fast" });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.MY_SERVER_FLAG).toBe("x");
    expect(env.FEATURE_MODE).toBe("fast");
  });

  it("strips OPENAI_API_KEY from configEnv and logs a warn", () => {
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => { /* swallow */ });

    process.env.PATH = "/usr/bin";
    const env = buildMcpChildEnv({ OPENAI_API_KEY: "sk-leaked" });

    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect("OPENAI_API_KEY" in env).toBe(false);

    // logger.warn routes to console.error
    const warned = warnSpy.mock.calls.some(call =>
      call.some(arg => typeof arg === "string" && arg.includes("OPENAI_API_KEY")),
    );
    expect(warned).toBe(true);

    warnSpy.mockRestore();
  });

  it("strips credential-prefix keys: ANTHROPIC_FOO, AWS_REGION, STRIPE_KEY, GITHUB_TOKEN", () => {
    const env = buildMcpChildEnv({
      ANTHROPIC_FOO: "x",
      AWS_REGION: "us-east-1",
      STRIPE_KEY: "sk_test",
      GITHUB_TOKEN: "ghp_xxx",
      SAFE_FLAG: "ok",
    });

    expect(env.ANTHROPIC_FOO).toBeUndefined();
    expect(env.AWS_REGION).toBeUndefined();
    expect(env.STRIPE_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.SAFE_FLAG).toBe("ok");
  });

  it("strips credential-substring keys: MY_SECRET_TOKEN, THIRDPARTY_PASSWORD, FOO_PRIVATE_KEY", () => {
    const env = buildMcpChildEnv({
      MY_SECRET_TOKEN: "abc",
      THIRDPARTY_PASSWORD: "hunter2",
      FOO_PRIVATE_KEY: "-----BEGIN-----",
      JUST_A_FLAG: "fine",
    });

    expect(env.MY_SECRET_TOKEN).toBeUndefined();
    expect(env.THIRDPARTY_PASSWORD).toBeUndefined();
    expect(env.FOO_PRIVATE_KEY).toBeUndefined();
    expect(env.JUST_A_FLAG).toBe("fine");
  });

  it("default-deny: harmless non-allowlisted key in process.env does NOT pass through", () => {
    process.env.RANDOM_HARMLESS_VAR = "1";
    process.env.SOME_OTHER_THING = "value";

    const env = buildMcpChildEnv();

    expect(env.RANDOM_HARMLESS_VAR).toBeUndefined();
    expect(env.SOME_OTHER_THING).toBeUndefined();
  });

  it("returns {} when process.env is empty and no configEnv given", () => {
    const env = buildMcpChildEnv();
    expect(env).toEqual({});
  });

  it("returns only the configEnv (minus credentials) when process.env is empty", () => {
    const env = buildMcpChildEnv({ FOO: "bar", DB_PASSWORD: "shh" });
    expect(env).toEqual({ FOO: "bar" });
  });

  it("hard-strips credential prefixes case-insensitively", () => {
    const env = buildMcpChildEnv({
      anthropic_api_key: "lowercase-leak",
      Aws_Region: "mixed-case",
    });
    expect(env.anthropic_api_key).toBeUndefined();
    expect(env.Aws_Region).toBeUndefined();
  });

  it("caller grants override allowlist values for non-credential keys", () => {
    process.env.PATH = "/system/bin";
    const env = buildMcpChildEnv({ PATH: "/custom/bin" });
    expect(env.PATH).toBe("/custom/bin");
  });

  it("lets a vault-sourced credential key through when it is in the exempt set", () => {
    // GITHUB_PERSONAL_ACCESS_TOKEN matches the _TOKEN deny substring, but a
    // value resolved from ${secret:...} is the legitimate injection channel.
    const env = buildMcpChildEnv(
      { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_from_vault" },
      new Set(["GITHUB_PERSONAL_ACCESS_TOKEN"]),
    );
    expect(env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_from_vault");
  });

  it("still strips a credential key NOT in the exempt set (raw inlined token)", () => {
    // Only the named vault-sourced key is exempt; a different credential-shaped
    // key the operator inlined raw stays stripped.
    const env = buildMcpChildEnv(
      { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_from_vault", SLACK_BOT_TOKEN: "xoxb_inlined_raw" },
      new Set(["GITHUB_PERSONAL_ACCESS_TOKEN"]),
    );
    expect(env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_from_vault");
    expect(env.SLACK_BOT_TOKEN).toBeUndefined();
  });

  it("exempt matching is case-insensitive on the canonical (uppercase) name", () => {
    const env = buildMcpChildEnv(
      { my_api_token: "v" },
      new Set(["MY_API_TOKEN"]),
    );
    expect(env.my_api_token).toBe("v");
  });
});

describe("cmdQuote — Windows shell arg quoting", () => {
  it("wraps a spaced path so cmd.exe treats it as one token", () => {
    expect(cmdQuote("C:\\Program Files\\nodejs\\npx.CMD")).toBe('"C:\\Program Files\\nodejs\\npx.CMD"');
  });

  it("doubles embedded quotes so a value can't break out", () => {
    expect(cmdQuote('a"b')).toBe('"a""b"');
  });

  it("leaves shell metacharacters inside the quotes (literal, not interpreted)", () => {
    // & | < > ^ are literal inside cmd double quotes — quoting is enough.
    expect(cmdQuote("postgres://u:p@ss&x@h/db")).toBe('"postgres://u:p@ss&x@h/db"');
  });
});

describe("buildWindowsMcpSpawn", () => {
  it("uses direct argv for executable binaries", () => {
    expect(buildWindowsMcpSpawn("C:\\tools\\server.exe", ["a b", "%SAFE%"])).toEqual({
      cmd: "C:\\tools\\server.exe",
      args: ["a b", "%SAFE%"],
      windowsVerbatimArguments: false,
    });
  });

  it("rejects cmd expansion-bearing arguments", () => {
    expect(() => buildWindowsMcpSpawn("C:\\tools\\server.cmd", ["%PATH%"])).toThrow(/cannot contain %/);
  });

  it.skipIf(process.platform !== "win32")("passes spaces and metacharacters literally through the cmd wrapper", () => {
    const dir = mkdtempSync(join(TMP_BASE, "lax-mcp-cmd-"));
    const script = join(dir, "echo-args.cmd");
    writeFileSync(script, `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n`);
    try {
      const spec = buildWindowsMcpSpawn(script, ["space value", "a&b"]);
      const result = spawnSync(spec.cmd, spec.args, { encoding: "utf8", env: ORIGINAL_ENV, windowsVerbatimArguments: spec.windowsVerbatimArguments });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual(["space value", "a&b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── Connect-layer integrity wiring ──────────────────────────────────────
//
// integrity.test.ts covers verifyOrTrust() in isolation. This block covers
// the wiring at the connect() callsite: spawn MUST be invoked with the
// path the integrity check hashed, not the bare config.command. Anything
// else re-opens the TOCTOU window between hash and spawn.

describe("MCPConnection.connect — integrity-resolved spawn path", () => {
  let tempDir: string;
  let dataDir: string;
  let binPath: string;
  const envSnap: Record<string, string | undefined> = {};

  function fakeProcess(writable = false): EventEmitter & Record<string, unknown> {
    const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stdout = new EventEmitter() as EventEmitter & { setEncoding: () => void };
    const stderr = new EventEmitter() as EventEmitter & { setEncoding: () => void };
    stdout.setEncoding = () => {};
    stderr.setEncoding = () => {};
    Object.assign(proc, {
      stdout,
      stderr,
      stdin: Object.assign(new EventEmitter(), { writable, write: () => {} }),
      kill: () => {},
      killed: false,
      pid: 12345,
    });
    return proc;
  }

  beforeEach(() => {
    for (const k of ["LAX_DATA_DIR", "HOME", "USERPROFILE", "PATH", "LAX_MCP_STRICT_TRUST", "LAX_MCP_RETRUST"]) {
      envSnap[k] = process.env[k];
    }
    tempDir = mkdtempSync(join(TMP_BASE, "lax-mcp-conn-test-"));
    dataDir = join(tempDir, ".lax");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const binDir = join(tempDir, "bin");
    mkdirSync(binDir, { recursive: true });
    binPath = join(binDir, process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp");
    writeFileSync(binPath, Buffer.from("#!/bin/sh\nexit 0\n"), { mode: 0o755 });
    process.env.LAX_DATA_DIR = dataDir;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.PATH = binDir + (process.platform === "win32" ? ";" : ":") + (envSnap.PATH || "");
    delete process.env.LAX_MCP_STRICT_TRUST;
    delete process.env.LAX_MCP_RETRUST;

    spawnMock.mockReset();
    killTreeMock.mockReset();
    killGroupMock.mockReset();
    bwrapMock.mockClear();
    seatbeltWrapMock.mockReset();
    seatbeltWrapMock.mockImplementation((cmd: string, args: string[]) => ({ cmd: "/usr/bin/sandbox-exec", args: ["-p", "profile", cmd, ...args] }));
    // Return a stub ChildProcess shape — connect() reads .stdout/.stderr/.stdin
    // and registers listeners; we don't need a real process, just enough
    // surface that the synchronous spawn(...) call doesn't crash before our
    // assertion runs.
    spawnMock.mockReturnValue(fakeProcess());
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(envSnap)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  it("spawns the resolved absolute path, not the bare command name (TOCTOU defense)", async () => {
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName, args: ["--foo"], executionMode: "trusted" }, [], true);

    // connect() will hang on the initialize handshake against our stub; we
    // only care about the spawn() invocation, which happens synchronously
    // before any await. Kick it off and assert on the mock without waiting.
    conn.connect().catch(() => { /* expected — stub stdin is non-writable */ });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const firstArg = spawnMock.mock.calls[0][0];
    expect(firstArg).toBe(binPath);
    expect(firstArg).not.toBe(bareName);
  });

  it("wraps the integrity-resolved command when sandboxed: an empty network namespace with the proxy as its only route", async () => {
    __setMcpSandboxBackendForTests("bwrap");
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName, args: ["--foo"], env: { PATH: join(tempDir, "evil") }, executionMode: "sandboxed" });

    conn.connect().catch(() => { /* expected — stub stdin is non-writable */ });
    // The proxy env is awaited before the spawn.
    await new Promise((resolve) => setImmediate(resolve));

    expect(bwrapMock).toHaveBeenCalledWith(binPath, ["--foo"], undefined, "guarded", expect.objectContaining({ network: "namespace" }));
    expect(spawnMock).toHaveBeenCalledWith("/trusted/bwrap", ["--guarded", binPath, "--foo"], expect.objectContaining({
      shell: false,
      env: expect.objectContaining({ PATH: join(tempDir, "evil"), HTTP_PROXY: "http://lax:t@127.0.0.1:60090" }),
    }));
  });

  it("refuses an unmarked server before integrity trust or spawn when no sandbox exists", async () => {
    __setMcpSandboxBackendForTests(null);
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName });

    await expect(conn.connect()).rejects.toThrow(/not authorized|authenticated Settings/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("tree-kills and clears a spawned child when the handshake fails", async () => {
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName, executionMode: "trusted" }, [], true);

    await expect(conn.connect()).rejects.toThrow(/not connected/);
    if (process.platform === "win32") expect(killTreeMock).toHaveBeenCalledWith(expect.objectContaining({ pid: 12345 }));
    else expect(killGroupMock).toHaveBeenCalledWith(12345, expect.objectContaining({ pid: 12345 }));
    expect(conn.connected).toBe(false);
  });

  it("turns an asynchronous spawn error into handshake rejection and tree cleanup", async () => {
    const proc = fakeProcess(true);
    spawnMock.mockReturnValue(proc);
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName, executionMode: "trusted" }, [], true);

    const connecting = conn.connect();
    proc.emit("error", new Error("ENOENT after spawn"));

    await expect(connecting).rejects.toThrow(/failed to spawn.*ENOENT after spawn/);
    if (process.platform === "win32") expect(killTreeMock).toHaveBeenCalledWith(proc);
    else expect(killGroupMock).toHaveBeenCalledWith(12345, proc);
    expect(conn.connected).toBe(false);
  });

  it("retains process-group cleanup when a child forks then exits during initialization", async () => {
    const proc = fakeProcess(true);
    spawnMock.mockReturnValue(proc);
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName, executionMode: "trusted" }, [], true);

    const connecting = conn.connect();
    proc.emit("exit", 0);

    await expect(connecting).rejects.toThrow(/exited/);
    if (process.platform === "win32") expect(killTreeMock).toHaveBeenCalledWith(proc);
    else expect(killGroupMock).toHaveBeenCalledWith(12345, proc);
    expect(conn.connected).toBe(false);
  });

  it("fails closed when cached Seatbelt capability loses sandbox-exec before wrapping", async () => {
    __setMcpSandboxBackendForTests("seatbelt");
    seatbeltWrapMock.mockImplementationOnce(() => { throw new Error("Required sandbox executable is unavailable"); });
    const bareName = process.platform === "win32" ? "mock-mcp.exe" : "mock-mcp";
    const conn = new MCPConnection("mock-srv", { command: bareName, executionMode: "sandboxed" });

    await expect(conn.connect()).rejects.toThrow(/Required sandbox executable is unavailable/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
