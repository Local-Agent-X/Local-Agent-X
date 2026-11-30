import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

import { buildMcpChildEnv } from "./child-env.js";
import { type MCPStdioLaunch, MCPStdioTransport } from "./stdio-transport.js";
import type { MCPJsonRpcMessage } from "./types.js";

const spawnMock = vi.hoisted(() => vi.fn());
const killTreeMock = vi.hoisted(() => vi.fn());
const killGroupMock = vi.hoisted(() => vi.fn());
const seatbeltWrapMock = vi.hoisted(() => vi.fn((cmd: string, args: string[]) => ({ cmd: "/usr/bin/sandbox-exec", args: ["-p", "profile", cmd, ...args] })));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});
vi.mock("../sandbox/seatbelt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox/seatbelt.js")>();
  return { ...actual, wrapForSeatbelt: seatbeltWrapMock };
});
vi.mock("../process-tree-kill.js", () => ({ killProcessTree: killTreeMock, killProcessGroup: killGroupMock }));
vi.mock("../tools/shell-proxy-env.js", () => ({ shellProxyEnv: async () => ({ HTTP_PROXY: "http://lax:t@127.0.0.1:60090" }) }));
vi.mock("../net/shell-egress-proxy.js", () => ({ currentShellEgressBridge: () => null }));

type FakeChild = EventEmitter & { stdout: EventEmitter; stdin: EventEmitter & { writable: boolean; write: ReturnType<typeof vi.fn> }; killed: boolean; pid: number };

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stdin = Object.assign(new EventEmitter(), { writable: true, write: vi.fn() });
  Object.assign(child, { stdout, stderr, stdin, killed: false, pid: 4242 });
  return child;
}

const isWin = process.platform === "win32";
const binary = isWin ? "C:\\tools\\server.exe" : "/opt/tools/server";

function launch(overrides: Partial<MCPStdioLaunch> = {}): MCPStdioLaunch {
  return { serverName: "srv", resolvedPath: binary, args: ["--flag", "a b"], configEnv: { SERVER_MODE: "fast" }, exemptEnvKeys: new Set(), sandbox: null, ...overrides };
}

let child: FakeChild;
beforeEach(() => {
  spawnMock.mockReset();
  killTreeMock.mockReset();
  killGroupMock.mockReset();
  child = fakeChild();
  spawnMock.mockReturnValue(child);
});

describe("MCPStdioTransport spawn", () => {
  it("runs a trusted binary at its resolved path with the filtered env and no proxy, synchronously", () => {
    const transport = new MCPStdioTransport(launch());
    void transport.start();

    // No await: nothing runs between the trust decision and the exec.
    expect(spawnMock).toHaveBeenCalledWith(binary, ["--flag", "a b"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildMcpChildEnv({ SERVER_MODE: "fast" }, new Set()),
      shell: false,
      detached: !isWin,
      windowsVerbatimArguments: false,
      windowsHide: true,
    });
    expect(spawnMock.mock.calls[0][2].env).not.toHaveProperty("HTTP_PROXY");
  });

  it.skipIf(!isWin)("runs a Windows .cmd shim through cmd.exe with verbatim, quoted argv", async () => {
    const shim = "C:\\Program Files\\srv\\server.cmd";
    const transport = new MCPStdioTransport(launch({ resolvedPath: shim, args: ["a b", "x&y"] }));
    await transport.start();

    const comspec = process.env.ComSpec || process.env.COMSPEC || `${process.env.SystemRoot || "C:\\Windows"}\\System32\\cmd.exe`;
    expect(spawnMock).toHaveBeenCalledWith(comspec, ["/d", "/v:off", "/s", "/c", '""C:\\Program Files\\srv\\server.cmd" "a b" "x&y""'], {
      stdio: ["pipe", "pipe", "pipe"],
      env: buildMcpChildEnv({ SERVER_MODE: "fast" }, new Set()),
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  });

  it("wraps a sandboxed server in its cage and gives it the proxy env", async () => {
    const transport = new MCPStdioTransport(launch({ sandbox: "seatbelt" }));
    await transport.start();

    expect(seatbeltWrapMock).toHaveBeenCalledWith(binary, ["--flag", "a b"], undefined, "guarded", true);
    expect(spawnMock).toHaveBeenCalledWith("/usr/bin/sandbox-exec", ["-p", "profile", binary, "--flag", "a b"], expect.objectContaining({
      shell: false,
      windowsVerbatimArguments: false,
      env: expect.objectContaining({ SERVER_MODE: "fast", HTTP_PROXY: "http://lax:t@127.0.0.1:60090" }),
    }));
  });
});

describe("MCPStdioTransport pipe", () => {
  it("writes one JSON line per message", async () => {
    const transport = new MCPStdioTransport(launch());
    await transport.start();
    expect(transport.writable).toBe(true);

    transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

    expect(child.stdin.write).toHaveBeenCalledWith('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\n');
  });

  it("reassembles lines split across chunks and skips what is not JSON", async () => {
    const transport = new MCPStdioTransport(launch());
    const received: MCPJsonRpcMessage[] = [];
    transport.onMessage = (m) => received.push(m);
    await transport.start();

    child.stdout.emit("data", '{"jsonrpc":"2.0","id":1,"res');
    child.stdout.emit("data", 'ult":"ok"}\nserver banner text\n\n{"jsonrpc":"2.0","method":"n"}\n{"partial"');

    expect(received).toEqual([{ jsonrpc: "2.0", id: 1, result: "ok" }, { jsonrpc: "2.0", method: "n" }]);
  });

  it("reports an exit as a close, stops being writable, and still reaps the group on close()", async () => {
    const transport = new MCPStdioTransport(launch());
    const onClose = vi.fn();
    transport.onClose = onClose;
    await transport.start();

    child.emit("exit", 1);

    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ message: "MCP server srv exited" }));
    expect(transport.writable).toBe(false);
    expect(transport.running).toBe(false);
    transport.close();
    if (isWin) expect(killTreeMock).toHaveBeenCalledWith(child);
    else expect(killGroupMock).toHaveBeenCalledWith(4242, child);
  });

  it("reports a spawn error as a close", async () => {
    const transport = new MCPStdioTransport(launch());
    const onClose = vi.fn();
    transport.onClose = onClose;
    await transport.start();

    child.emit("error", new Error("ENOENT"));

    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ message: "MCP server srv failed to spawn: ENOENT" }));
    transport.close();
    expect(transport.running).toBe(false);
  });

  it("reports a stdin write error (EPIPE after the server exits) as a close instead of throwing", async () => {
    const transport = new MCPStdioTransport(launch());
    const onClose = vi.fn();
    transport.onClose = onClose;
    await transport.start();

    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    // EventEmitter throws an 'error' event that has no listener.
    expect(() => child.stdin.emit("error", epipe)).not.toThrow();

    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ message: "MCP server srv stdin failed: write EPIPE" }));
  });
});
