// canonicalFetch's one exception to the private-address block: the origin of
// an MCP server the user approved (owner's ruling 2026-11-30: a server on the
// home network, added in Settings or by the agent through its card). Exactly
// that origin, on every hop; never a redirect to another private address,
// never a cloud metadata endpoint, never this machine; strict web access
// still wants the host on its allowlist; and every other tool, web_fetch and
// http_request included, keeps refusing the same address.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as dns } from "node:dns";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setInterfaceAddressesForTests } from "../security/layer/loopback-grant.js";

// Scripted answers in place of the dial: no test here sends a packet to a
// private address. The real Agent and Response stay, so the dispatcher a hop
// is given can be compared.
const undiciMock = vi.hoisted(() => ({
  seen: [] as Array<{ url: string; dispatcher: unknown }>,
  answer: null as null | ((url: string) => { status: number; location?: string }),
}));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (url: unknown, opts?: { dispatcher?: unknown }) => {
      undiciMock.seen.push({ url: String(url), dispatcher: opts?.dispatcher });
      const a = undiciMock.answer?.(String(url)) ?? { status: 200 };
      const headers: Record<string, string> = { "content-type": "text/plain" };
      if (a.location) headers.location = a.location;
      return new actual.Response(a.status >= 300 && a.status < 400 ? null : "device answered", { status: a.status, headers });
    },
  };
});

const { canonicalFetch, EgressRedirectBlocked, pinningLookup } = await import("./web-egress.js");
const { webFetchTool, createHttpRequestTool } = await import("./web-tools.js");
const { getRuntimeConfig, setRuntimeConfig } = await import("../config.js");

const SERVER = "https://192.168.1.50:8443/mcp";
let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-private-origin-"));
  process.env.LAX_DATA_DIR = dir;
  undiciMock.seen = [];
  undiciMock.answer = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

function strict(allow: string[]): void {
  writeFileSync(join(dir, "security.json"), JSON.stringify({ egressMode: "strict" }));
  writeFileSync(join(dir, "egress-allowlist.json"), JSON.stringify(allow));
}

async function refusal(url: string, allowPrivateOrigin?: string): Promise<unknown> {
  return canonicalFetch(url, { allowPrivateOrigin, timeoutMs: 2_000 }).then(() => null, (e: unknown) => e);
}

describe("an approved MCP server's origin on the local network", () => {
  it("reaches a 192.168.x server the user added, and refuses the same address without the approval", async () => {
    const r = await canonicalFetch(SERVER, { method: "POST", body: "{}", allowPrivateOrigin: SERVER });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("device answered");
    expect(undiciMock.seen.map(s => s.url)).toEqual([SERVER]);

    undiciMock.seen = [];
    expect(await refusal(SERVER)).toBeInstanceOf(EgressRedirectBlocked);
    expect(undiciMock.seen).toEqual([]);
  });

  it.each([
    ["10.x", "https://10.0.0.7/mcp"],
    ["shared address space", "https://100.64.1.2/mcp"],
    ["IPv4 link local", "https://169.254.10.20/mcp"],
    ["IPv6 unique local", "https://[fd12:3456::5]:8443/mcp"],
    ["IPv6 link local", "https://[fe80::1]/mcp"],
    ["a .local name", "https://hub.local/mcp"],
  ])("reaches a %s origin it was approved at, and not without", async (_kind, url) => {
    expect((await canonicalFetch(url, { allowPrivateOrigin: url })).status).toBe(200);
    expect(await refusal(url)).toBeInstanceOf(EgressRedirectBlocked);
    expect(undiciMock.seen.map(s => s.url)).toEqual([url]);
  });

  it("covers exactly the approved origin: another port, scheme or address on the same network is refused before any dial", async () => {
    for (const url of ["https://192.168.1.50:9000/mcp", "http://192.168.1.50:8443/mcp", "https://192.168.1.51:8443/mcp", "https://192.168.1.50/mcp"]) {
      expect(await refusal(url, SERVER)).toBeInstanceOf(EgressRedirectBlocked);
    }
    expect(undiciMock.seen).toEqual([]);
  });

  it("follows a redirect on the approved origin, and refuses one to any other private address before dialing it", async () => {
    undiciMock.answer = (url) => (url === SERVER ? { status: 307, location: "/mcp/v2" } : { status: 200 });
    expect((await canonicalFetch(SERVER, { allowPrivateOrigin: SERVER })).status).toBe(200);
    expect(undiciMock.seen.map(s => s.url)).toEqual([SERVER, "https://192.168.1.50:8443/mcp/v2"]);

    for (const location of ["https://192.168.1.51:8443/mcp", "https://10.0.0.1/", "http://169.254.169.254/latest/meta-data/", "https://192.168.1.50:9000/"]) {
      undiciMock.seen = [];
      undiciMock.answer = (url) => (url === SERVER ? { status: 302, location } : { status: 200 });
      expect(await refusal(SERVER, SERVER)).toBeInstanceOf(EgressRedirectBlocked);
      expect(undiciMock.seen.map(s => s.url)).toEqual([SERVER]);
    }
  });

  it.each([
    "http://169.254.169.254/latest/meta-data/", "http://169.254.170.2/v2/credentials", "http://100.100.100.200/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/", "http://[fd20:ce::254]/computeMetadata/v1/", "http://metadata.google.internal/computeMetadata/v1/",
    "https://kubernetes.default.svc.cluster.local/api",
  ])("refuses the cloud metadata address %s even when it is the configured origin", async (url) => {
    expect(await refusal(url, url)).toBeInstanceOf(EgressRedirectBlocked);
    expect(undiciMock.seen).toEqual([]);
  });

  it("never reaches this machine's own network address, configured or not, by address or by an approved name", async () => {
    _setInterfaceAddressesForTests(() => ["127.0.0.1", "::1", "192.168.1.77"]);
    try {
      const url = "https://192.168.1.77:7007/mcp";
      expect(await refusal(url, url)).toBeInstanceOf(EgressRedirectBlocked);
      expect(undiciMock.seen).toEqual([]);
      vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "192.168.1.77", family: 4 }] as never);
      const pinned = await new Promise<Error | null>((resolve) => pinningLookup("me.home.example")("me.home.example", {}, (err) => resolve(err)));
      expect(pinned?.message).toMatch(/DNS rebinding protection/);
    } finally {
      _setInterfaceAddressesForTests(null);
    }
  });

  it("under strict web access still needs the host on the allowlist", async () => {
    strict(["mcp.example.com"]);
    const e = await refusal(SERVER, SERVER);
    expect(e).toBeInstanceOf(EgressRedirectBlocked);
    expect((e as InstanceType<typeof EgressRedirectBlocked>).action).toEqual({ kind: "allow-host", host: "192.168.1.50" });
    expect(undiciMock.seen).toEqual([]);
    strict(["192.168.1.50"]);
    expect((await canonicalFetch(SERVER, { allowPrivateOrigin: SERVER })).status).toBe(200);
  });

  it("under strict local-only mode is refused before any dial, on the first request and on a redirect hop", async () => {
    const saved = getRuntimeConfig();
    setRuntimeConfig({ ...saved, localOnlyMode: true });
    try {
      for (const url of [SERVER, "https://hub.local/mcp", "https://[fd12:3456::5]:8443/mcp"]) {
        const e = await refusal(url, url);
        expect(e).toBeInstanceOf(EgressRedirectBlocked);
        expect((e as Error).message).toMatch(/local-only/);
      }
      expect(undiciMock.seen).toEqual([]);

      // A same-origin hop from a loopback service the user added, onto the approved device.
      const local = "http://127.0.0.1:9123/mcp";
      undiciMock.answer = (url) => (url === local ? { status: 302, location: SERVER } : { status: 200 });
      const e = await canonicalFetch(local, { operatorLocalService: local, allowPrivateOrigin: SERVER }).then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(EgressRedirectBlocked);
      expect(undiciMock.seen.map(s => s.url)).toEqual([local]);
    } finally {
      setRuntimeConfig(saved);
    }
  });
});

// Approval is per call, never per address: an MCP request to the device
// leaves the agent's own web tools exactly where they were.
describe("web_fetch and http_request to the same private origin", () => {
  it("are still refused, after an approved MCP request reached it", async () => {
    expect((await canonicalFetch(SERVER, { allowPrivateOrigin: SERVER })).status).toBe(200);
    undiciMock.seen = [];
    const fetched = await webFetchTool.execute({ url: SERVER });
    expect(fetched.isError).toBe(true);
    expect(String(fetched.content)).toMatch(/192\.168\.1\.50/);
    const requested = await createHttpRequestTool().execute({ url: SERVER, method: "POST", body: "{}" });
    expect(requested.isError).toBe(true);
    expect(String(requested.content)).toMatch(/192\.168\.1\.50/);
    expect(undiciMock.seen).toEqual([]);
  });
});

// A name the server was configured by may resolve to a device on the local
// network; no other name may, and that name never to metadata or loopback.
describe("the DNS pin for an approved name", () => {
  type Answer = { address: string; family: number };
  const resolveTo = (answers: Answer[]) => vi.spyOn(dns, "lookup").mockResolvedValue(answers as never);
  const lookup = (approved: string | undefined, host: string) => new Promise<{ err: Error | null; addresses: Answer[] }>((resolve) => {
    pinningLookup(approved)(host, {}, (err, addresses) => resolve({ err, addresses }));
  });

  it("pins the approved name to its local-network answer", async () => {
    resolveTo([{ address: "192.168.1.50", family: 4 }]);
    expect(await lookup("mcp.home.example", "mcp.home.example")).toEqual({ err: null, addresses: [{ address: "192.168.1.50", family: 4 }] });
    resolveTo([{ address: "fd12:3456::5", family: 6 }]);
    expect(await lookup("mcp.home.example", "MCP.home.example.")).toEqual({ err: null, addresses: [{ address: "fd12:3456::5", family: 6 }] });
  });

  it("refuses the same answer for any other name, or with no approval", async () => {
    resolveTo([{ address: "192.168.1.50", family: 4 }]);
    expect((await lookup("mcp.home.example", "other.example")).err?.message).toMatch(/DNS rebinding protection/);
    expect((await lookup(undefined, "mcp.home.example")).err?.message).toMatch(/DNS rebinding protection/);
  });

  it.each([
    "169.254.169.254", "100.100.100.200", "127.0.0.1", "0.0.0.0", "fd20:ce::254", "fd00:ec2::254", "fd00:ec2:0:0:0:0:0:254",
  ])("refuses the approved name resolving to %s", async (address) => {
    resolveTo([{ address: "192.168.1.50", family: 4 }, { address, family: address.includes(":") ? 6 : 4 }]);
    expect((await lookup("mcp.home.example", "mcp.home.example")).err?.message).toMatch(/Blocked/);
  });

  it("gives a hop on the approved name its own dispatcher, and every other hop the shared one", async () => {
    const url = "https://mcp.home.example/mcp";
    await canonicalFetch(url, { allowPrivateOrigin: url });
    await canonicalFetch("https://mcp.example.com/mcp", { allowPrivateOrigin: url });
    await canonicalFetch("https://mcp.home.example:8443/mcp", { allowPrivateOrigin: url });
    const [approved, other, otherPort] = undiciMock.seen.map(s => s.dispatcher);
    expect(approved).not.toBe(other);
    expect(otherPort).toBe(other);
  });
});
