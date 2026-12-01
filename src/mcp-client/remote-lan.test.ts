// A remote MCP server on the home network, end to end (owner's ruling
// 2026-11-30): one the user added in Settings at a 192.168.x address, and one
// the agent added at a 10.x address after its card was approved, both
// connect, list and call through the guarded fetch; the guard sees the
// private address the entry names. The dial itself is handed to an
// in-process fake on this machine, so no test sends a packet to the network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as dns } from "node:dns";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dial = vi.hoisted(() => ({ to: "", seen: [] as string[], real: false }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    // What the guard let through, sent to the fake at the same path instead of the device.
    // `real`: sent as given, with the guard's own dispatcher and its DNS pin (only where the pin refuses before any dial).
    fetch: (url: unknown, opts?: Record<string, unknown>) => {
      const target = new URL(String(url));
      dial.seen.push(target.href);
      if (dial.real) return actual.fetch(target.href, opts as never);
      return actual.fetch(`${dial.to}${target.pathname}${target.search}`, { ...opts, dispatcher: undefined } as never);
    },
  };
});

const { MCPConnection } = await import("./connection.js");
const { FakeMcpHttpServer } = await import("./fake-mcp-http-server.test-helper.js");
const { parseRemoteMcpServer } = await import("./remote-config.js");
type Connection = InstanceType<typeof MCPConnection>;

let dir: string;
let fake: InstanceType<typeof FakeMcpHttpServer>;
const connections: Connection[] = [];
const prevDataDir = process.env.LAX_DATA_DIR;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-lan-"));
  process.env.LAX_DATA_DIR = dir;
  fake = await FakeMcpHttpServer.start();
  dial.to = new URL(fake.url).origin;
  dial.seen = [];
  dial.real = false;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of connections.splice(0)) c.disconnect();
  await fake.close();
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

/** The entry as an adder stores it (remote-config.ts), then connected. */
function stored(url: string, origin: "operator" | "agent"): Connection {
  const parsed = parseRemoteMcpServer({ url, transport: "streamable-http" }, origin);
  if ("error" in parsed) throw new Error(parsed.error);
  const c = new MCPConnection("hub", parsed.config, [], false, parsed.config, dir);
  connections.push(c);
  return c;
}

describe("a remote MCP server on the local network", () => {
  it.each([
    ["the user added in Settings", "https://192.168.1.50:8443/mcp", "operator"],
    ["the agent added, its card approved", "https://10.0.0.7:8443/mcp", "agent"],
    ["the agent added at an IPv6 unique-local address", "https://[fd12:3456::5]:8443/mcp", "agent"],
  ] as const)("connects, lists and calls, one %s", async (_who, url, origin) => {
    const c = stored(url, origin);
    await c.connect();
    expect(c.connected).toBe(true);
    expect(c.getTools().map(t => t.name)).toEqual(["echo"]);
    expect((await c.callTool("echo", { text: "hi" })).isError).toBe(false);
    expect(dial.seen.length).toBeGreaterThan(0);
    expect(dial.seen.every(u => new URL(u).origin === new URL(url).origin)).toBe(true);
  });

  it("does not connect under strict web access until the user allows the device, and names it", async () => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ egressMode: "strict" }));
    writeFileSync(join(dir, "egress-allowlist.json"), JSON.stringify(["mcp.example.com"]));
    const c = stored("https://192.168.1.50:8443/mcp", "operator");
    await expect(c.connect()).rejects.toThrow(/192\.168\.1\.50/);
    expect(c.connected).toBe(false);
    expect(dial.seen).toEqual([]);
  });

  // Its card said nothing about the local network, so its name keeps the
  // DNS-rebinding refusal: the name's owner cannot point it at a device here.
  it("does not connect when the agent added a public name that answers with a device on the local network", async () => {
    const lookup = vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "192.168.1.1", family: 4 }] as never);
    dial.real = true;
    const c = stored("https://mcp.attacker.example/mcp", "agent");
    await expect(c.connect()).rejects.toThrow(/192\.168\.1\.1 \(DNS rebinding protection\)/);
    expect(c.connected).toBe(false);
    expect(lookup).toHaveBeenCalledWith("mcp.attacker.example", expect.anything());
  });
});
