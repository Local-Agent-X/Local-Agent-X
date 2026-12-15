// The home network listener over real sockets: TLS with this machine's
// certificate, whose pin a caller checks in the handshake; a caller whose
// clock is a day behind this machine's still connects; plain HTTP on its port
// is refused unread; it answers only while the owner has the home network on,
// at its own port; a public address on either end of a connection is refused
// before its token is read; and boot starts it beside this computer's
// listener only when the home network is on, never on a port taken.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect, type PeerCertificate } from "node:tls";
import { connect as netConnect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROTOCOL_VERSION } from "../mcp-client/types.js";
import { generateBwrapArgs } from "../sandbox/bwrap.js";
import { mcpServeReservedPorts } from "../security/layer/mcp-serve-port.js";
import { makeServeCertificate, serveCertificate, type ServeCertificate } from "./cert.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { createServeRequestHandler, type McpServeListener, type McpServing, startMcpServeListener, startMcpServing } from "./listener.js";
import { issuePeerToken, ServeFloodGuard } from "./peer-auth.js";
import type { ServedToolRunner } from "./rpc-server.js";
import { HOME_NETWORK_REACH, HOME_NETWORK_SYSTEM_PROMPTS, homeNetworkSystemPrompt, MAX_CONNECTIONS_PER_SOURCE } from "./serve-reach.js";

interface Reply { status: number; body: string }

const DAY_MS = 86_400_000;
let dir: string;
let lan: McpServeListener | null = null;
let serving: McpServing | null = null;
const tools = vi.fn<ServedToolRunner>(async (peer, name) => ({ content: [{ type: "text", text: `${name} for ${peer.name}` }] }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-lan-"));
  tools.mockClear();
});
afterEach(async () => {
  await lan?.close();
  await serving?.close();
  lan = null;
  serving = null;
  rmSync(dir, { recursive: true, force: true });
});

// A port released after probing can be handed out again by the next probe, so
// a caller that needs a port distinct from ones it already holds names them.
async function freePort(...taken: number[]): Promise<number> {
  for (;;) {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    if (!taken.includes(port)) return port;
  }
}

/** The home network listener on a free port, with serving and the home network turned on at that port. */
async function serveLan(tls: ServeCertificate = serveCertificate(dir), homeNetwork = true): Promise<number> {
  lan = await startMcpServeListener({ port: 0, dataDir: dir, tools, tls });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: lan.port === 1 ? 2 : lan.port - 1, homeNetwork, lanPort: lan.port }, dir);
  return lan.port;
}

const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "1" } } });

/** An initialize over TLS. `ca` given, the certificate is verified against it at this process's clock; otherwise the caller checks the pin. */
function callTls(port: number, token: string, opts: { ca?: string; host?: string } = {}): Promise<Reply & { pin: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: "127.0.0.1", port, method: "POST", path: "/mcp",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Host: opts.host ?? `office-pc.local:${port}` },
      ...(opts.ca ? { ca: opts.ca, checkServerIdentity: () => undefined } : { rejectUnauthorized: false }),
    }, (res) => {
      const pin = (res.socket as unknown as { getPeerCertificate(): PeerCertificate }).getPeerCertificate().fingerprint256;
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8"), pin }));
    });
    req.on("error", reject);
    req.end(initialize);
  });
}

describe("the home network listener", () => {
  it("binds every address, so a DHCP change of this machine's address needs no restart", async () => {
    await serveLan();
    expect(["::", "0.0.0.0"]).toContain(lan!.address);
  });

  it("completes a TLS handshake whose certificate is the pinned one, then serves the token", async () => {
    const tls = serveCertificate(dir);
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serveLan(tls);
    const pin = await new Promise<string>((resolve, reject) => {
      const socket = tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
        resolve(socket.getPeerCertificate().fingerprint256);
        socket.end();
      });
      socket.on("error", reject);
    });
    expect(pin).toBe(tls.pin);
    const reply = await callTls(port, token);
    expect(reply.pin).toBe(tls.pin);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).result.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("verifies against the certificate as its own anchor, and a caller whose clock is a day behind this machine's still connects", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    // This machine's clock runs a day ahead of the caller's (this process's).
    const tls = makeServeCertificate(Date.now() + DAY_MS);
    const port = await serveLan(tls);
    const reply = await callTls(port, token, { ca: tls.cert });
    expect(reply.status).toBe(200);
    // Another machine's certificate is refused by a caller that trusts only this one.
    await expect(callTls(port, token, { ca: makeServeCertificate().cert })).rejects.toThrow();
  });

  it("refuses plain HTTP on its port: no handshake, no answer, nothing run", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serveLan();
    await expect(new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, (res) => resolve(res.statusCode ?? 0));
      req.on("error", reject);
      req.setTimeout(5_000, () => req.destroy(new Error("timed out")));
      req.end(initialize);
    })).rejects.toThrow();
    expect(tools).not.toHaveBeenCalled();
  });

  it("answers nothing while the home network is off, or set to another port, though serving is on", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serveLan(serveCertificate(dir), false);
    expect((await callTls(port, token)).status).toBe(503);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), homeNetwork: true, lanPort: port === 65535 ? port - 2 : port + 1 }, dir);
    expect((await callTls(port, token)).status).toBe(503);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), homeNetwork: true, lanPort: port, port }, dir);
    expect((await callTls(port, token)).status).toBe(503);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), port: port - 1 }, dir);
    expect((await callTls(port, token)).status).toBe(200);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: false }, dir);
    expect((await callTls(port, token)).status).toBe(503);
  });

  it("requires the Host header to name its port, under any name the caller knows it by", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    const port = await serveLan();
    expect((await callTls(port, token, { host: `192.168.1.20:${port}` })).status).toBe(200);
    expect((await callTls(port, token, { host: `[fe80::1]:${port}` })).status).toBe(200);
    expect((await callTls(port, token, { host: `office-pc.local:${port + 1}` })).status).toBe(421);
    expect((await callTls(port, token, { host: "office-pc.local" })).status).toBe(421);
  });

  it("drops a connection past the cap one address may hold, so one host cannot take every slot", async () => {
    const port = await serveLan();
    const open = (): Promise<Socket> => new Promise((resolve, reject) => {
      const socket = netConnect({ host: "127.0.0.1", port }, () => resolve(socket));
      socket.on("error", () => undefined);
      socket.once("error", reject);
    });
    const closed = (socket: Socket) => new Promise<boolean>((resolve) => {
      if (socket.destroyed) return resolve(true);
      const timer = setTimeout(() => resolve(false), 1_500);
      socket.once("close", () => { clearTimeout(timer); resolve(true); });
    });
    const held: Socket[] = [];
    try {
      for (let i = 0; i < MAX_CONNECTIONS_PER_SOURCE; i++) held.push(await open());
      const extra = await open();
      held.push(extra);
      expect(await closed(extra)).toBe(true);
      expect(held.slice(0, MAX_CONNECTIONS_PER_SOURCE).some((s) => s.destroyed)).toBe(false);
      held[0].destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const again = await open();
      held.push(again);
      expect(await closed(again)).toBe(false);
    } finally {
      for (const socket of held) socket.destroy();
    }
  });

  it("refuses an app on this computer's token from the home network, as it does a wrong one", async () => {
    const { token } = issuePeerToken("local-app", "Staff Hub", dir);
    const guard = new ServeFloodGuard();
    const handle = createServeRequestHandler(() => 7018, dir, guard, tools, HOME_NETWORK_REACH);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: 7017, homeNetwork: true, lanPort: 7018 }, dir);
    expect(await fakeRequest(handle, token, "192.168.1.20", "192.168.1.5")).toBe(401);
  });
});

/** A request handed straight to the handler, from `remote` to `local`; the status it was answered with. */
async function fakeRequest(handle: ReturnType<typeof createServeRequestHandler>, token: string, remote: string, local: string): Promise<number> {
  const req = Object.assign(new EventEmitter(), {
    method: "POST", url: "/mcp", headers: { host: "192.168.1.5:7018", authorization: `Bearer ${token}` }, socket: { remoteAddress: remote, localAddress: local },
  }) as unknown as IncomingMessage;
  let status = 0;
  const res = { headersSent: false, writeHead: (s: number) => { status = s; }, end: () => undefined } as unknown as ServerResponse;
  await handle(req, res);
  return status;
}

describe("the addresses it answers", () => {
  it("refuses a public address on either end before reading a token, and counts nothing against it", async () => {
    const { token } = issuePeerToken("machine", "Office PC", dir);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: 7017, homeNetwork: true, lanPort: 7018 }, dir);
    const guard = new ServeFloodGuard();
    const handle = createServeRequestHandler(() => 7018, dir, guard, tools, HOME_NETWORK_REACH);
    for (const [remote, local] of [["8.8.8.8", "192.168.1.5"], ["::ffff:203.0.113.9", "::ffff:192.168.1.5"], ["2001:4860::1", "fd00::5"], ["100.64.0.7", "100.64.0.5"], ["192.168.1.20", "81.2.69.160"]]) {
      expect(await fakeRequest(handle, token, remote, local), `${remote} -> ${local}`).toBe(403);
      expect(guard.lockedFor(remote)).toBe(0);
    }
    expect(tools).not.toHaveBeenCalled();
  });

  it("answers this computer, private use, link local and unique local addresses", () => {
    for (const [remote, local] of [["::ffff:127.0.0.1", "::ffff:127.0.0.1"], ["192.168.1.20", "192.168.1.5"], ["::ffff:10.0.0.4", "::ffff:10.0.0.2"], ["fe80::1%eth0", "fe80::2%eth0"], ["fd12::7", "fd12::5"], ["169.254.3.3", "169.254.4.4"]]) {
      expect(HOME_NETWORK_REACH.admits({ remoteAddress: remote, localAddress: local }), `${remote} -> ${local}`).toBe(true);
    }
    expect(HOME_NETWORK_REACH.admits({ remoteAddress: "192.168.1.20" })).toBe(false);
  });
});

describe("starting at boot", () => {
  async function turnOn(lanPort: number, homeNetwork = true): Promise<number> {
    const port = await freePort(lanPort);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port, homeNetwork, lanPort }, dir);
    return port;
  }

  it("starts the home network listener beside this computer's only when the owner turned it on", async () => {
    const lanPort = await freePort();
    await turnOn(lanPort, false);
    serving = await startMcpServing({ refusePorts: [], dataDir: dir, tools });
    expect(serving?.homeNetwork).toBeNull();
    await serving?.close();
    const port = await turnOn(lanPort);
    serving = await startMcpServing({ refusePorts: [], dataDir: dir, tools });
    expect(serving?.loopback.port).toBe(port);
    expect(serving?.loopback.address).toBe("127.0.0.1");
    expect(serving?.homeNetwork?.port).toBe(lanPort);
    expect(mcpServeReservedPorts(dir)).toContain(String(lanPort));
    const { token } = issuePeerToken("machine", "Office PC", dir);
    expect((await callTls(lanPort, token)).pin).toBe(serveCertificate(dir).pin);
  });

  it("never takes this computer's port or one of the app's own for the home network, and keeps this computer's listener", async () => {
    const lanPort = await freePort();
    await turnOn(lanPort);
    serving = await startMcpServing({ refusePorts: [lanPort], dataDir: dir, tools });
    expect(serving?.loopback).toBeTruthy();
    expect(serving?.homeNetwork).toBeNull();
    await serving?.close();
    const port = await turnOn(lanPort);
    writeMcpServeConfig({ ...readMcpServeConfig(dir), lanPort: port }, dir);
    serving = await startMcpServing({ refusePorts: [], dataDir: dir, tools });
    expect(serving?.loopback.port).toBe(port);
    expect(serving?.homeNetwork).toBeNull();
  });
});

describe("where it runs", () => {
  it("binds under the Linux whole-server cage, which keeps the host's network", () => {
    const home = mkdtempSync(join(tmpdir(), "lax-serve-cage-home-"));
    try {
      expect(generateBwrapArgs(home, "server")).not.toContain("--unshare-net");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("has words for what Windows, macOS and a Linux firewall may ask, with the port filled in", () => {
    expect(homeNetworkSystemPrompt("win32", 7018)).toMatch(/private networks/);
    expect(homeNetworkSystemPrompt("darwin", 7018)).toMatch(/Local Network/);
    expect(homeNetworkSystemPrompt("linux", 7018)).toContain("TCP port 7018");
    expect(homeNetworkSystemPrompt("aix", 7018)).toBeNull();
    for (const text of Object.values(HOME_NETWORK_SYSTEM_PROMPTS)) expect(text).not.toMatch(/[<>`*]/);
  });
});
