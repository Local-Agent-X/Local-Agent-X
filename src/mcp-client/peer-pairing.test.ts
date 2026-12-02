// Pairing with another Agent X, the calling side, against a real serving
// machine (B) in this process. A machine in the middle reads nothing the
// caller sends after the first message: a certificate swapped on every
// message shows the two owners different codes, and one swapped only on the
// reveal or only on the claim gets a connection closed before a byte of the
// request, so B issues it nothing. One attempt per entry name at a time, a
// few at once, and a cancel holds even when the claim was already out.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getSecretsStoreSingleton, SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { makeServeCertificate, serveCertificate } from "../mcp-serve/cert.js";
import { readMcpServeConfig, writeMcpServeConfig } from "../mcp-serve/config.js";
import { createServeRequestHandler, startMcpServeListener, type McpServeListener } from "../mcp-serve/listener.js";
import { servePairing } from "../mcp-serve/pairing.js";
import { ServeFloodGuard } from "../mcp-serve/peer-auth.js";
import { createHomeNetworkServer, HOME_NETWORK_REACH } from "../mcp-serve/serve-reach.js";
import type { ServedToolRunner } from "../mcp-serve/rpc-server.js";
import type { MCPServerConfig } from "./types.js";
import { postPairMessage, resolvePairTarget } from "./peer-pairing-exchange.js";
import {
  cancelPeerPairing, confirmPeerPairing, peerPairings, peerTokenSecretName, startPeerPairing, type PeerEntryStore, type PeerPairingView,
} from "./peer-pairing.js";

let dir: string;
let lan: McpServeListener | null = null;
const closers: Array<() => Promise<void>> = [];
const prevDataDir = process.env.LAX_DATA_DIR;
const prevVault = getSecretsStoreSingleton();
const tools: ServedToolRunner = async () => ({ content: [{ type: "text", text: "ok" }] });

function entryStore(): PeerEntryStore & { entries: Map<string, MCPServerConfig> } {
  const entries = new Map<string, MCPServerConfig>();
  return {
    entries,
    getServers: () => [...entries].map(([name, c]) => ({ name, kind: "remote", ...("tlsPin" in c && c.tlsPin ? { peer: { tlsPin: c.tlsPin } } : {}) })),
    addServer: (name, config) => { entries.set(name, config); },
    removeServer: (name) => { entries.delete(name); },
    reload: async () => undefined,
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-peer-pairing-"));
  process.env.LAX_DATA_DIR = dir;
  setSecretsStoreSingleton(new SecretsStore(join(dir, "vault")));
  lan = await startMcpServeListener({ port: 0, dataDir: dir, tools, tls: serveCertificate(dir) });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, homeNetwork: true, lanPort: lan.port }, dir);
});
afterEach(async () => {
  for (const p of peerPairings()) cancelPeerPairing(p.id);
  servePairing().close();
  for (const close of closers.splice(0)) await close();
  await lan?.close();
  lan = null;
  if (prevVault) setSecretsStoreSingleton(prevVault);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const address = () => `127.0.0.1:${lan!.port}`;
const shownCode = () => servePairing().view().attempt?.code ?? "";

function confirmAndSettle(id: string, store: PeerEntryStore): Promise<PeerPairingView> {
  return new Promise((resolve) => { confirmPeerPairing(id, store, resolve, 10); });
}

/** Everything a machine in the middle read of the requests it answered with its own certificate. */
interface Middle { port: number; requests: string[]; bytes: number }

/**
 * This machine (B) as the caller reaches it through the middle: its handler
 * answers as the listener at `port`, the address the caller dials, while its
 * socket is on another port, which the middle passes connections on to.
 */
async function servingBehind(port: number): Promise<number> {
  const cert = serveCertificate(dir);
  const server = createHomeNetworkServer(cert, {});
  const handle = createServeRequestHandler(() => port, dir, new ServeFloodGuard(), tools, HOME_NETWORK_REACH, cert.pin);
  server.on("request", (req, res) => { void handle(req, res); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  writeMcpServeConfig({ ...readMcpServeConfig(dir), lanPort: port }, dir);
  closers.push(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
  return (server.address() as AddressInfo).port;
}

/**
 * A machine in the middle, at the address the caller dials: connection n (1
 * the commit, 2 the reveal, 3 on the claims) is passed through to B untouched
 * unless `swaps(n)`, when it is answered with the middle's own certificate and
 * whatever it reads is kept.
 */
async function middleSwapping(swaps: (n: number) => boolean): Promise<Middle> {
  const own = makeServeCertificate();
  const read: Middle = { port: 0, requests: [], bytes: 0 };
  const fake: HttpsServer = createHttpsServer({ key: own.key, cert: own.cert, minVersion: "TLSv1.3" }, (req, res) => {
    read.requests.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "waiting" }));
  });
  fake.on("secureConnection", (s) => s.on("data", (d: Buffer) => { read.bytes += d.length; }));
  const sockets = new Set<Socket>();
  let n = 0;
  let behind = 0;
  const relay: NetServer = createNetServer((c) => {
    sockets.add(c);
    if (swaps(++n)) { fake.emit("connection", c); return; }
    const up = netConnect(behind, "127.0.0.1");
    sockets.add(up);
    c.pipe(up).pipe(c);
    up.on("error", () => c.destroy());
    c.on("error", () => up.destroy());
  });
  await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
  read.port = (relay.address() as AddressInfo).port;
  behind = await servingBehind(read.port);
  closers.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((done) => relay.close(() => done()));
    fake.close();
  });
  return read;
}

describe("a machine in the middle", () => {
  it("a certificate swapped on every message shows the two owners different codes", async () => {
    servePairing().open();
    const middle = makeServeCertificate();
    const toB = await resolvePairTarget(address());
    const relay = createHttpsServer({ key: middle.key, cert: middle.cert, minVersion: "TLSv1.3" }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void postPairMessage(toB, JSON.parse(Buffer.concat(chunks).toString())).then((answer) => {
          res.writeHead(answer.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(answer.body));
        });
      });
    });
    await new Promise<void>((done) => relay.listen(0, "127.0.0.1", done));
    closers.push(() => new Promise<void>((done) => { relay.close(() => done()); relay.closeAllConnections(); }));
    const started = await startPeerPairing({ address: `127.0.0.1:${(relay.address() as AddressInfo).port}`, serverName: "office", myName: "Laptop" }, entryStore());
    if (!("pairing" in started)) throw new Error(started.error);
    expect(started.pairing.pin).toBe(middle.pin);
    expect(servePairing().view().attempt?.state).toBe("compare-codes");
    expect(started.pairing.code).not.toBe(shownCode());
  });

  it("swapped only on the reveal, it reads nothing: the caller closes the connection before writing a byte", async () => {
    servePairing().open();
    const middle = await middleSwapping((n) => n === 2);
    const started = await startPeerPairing({ address: `127.0.0.1:${middle.port}`, serverName: "office", myName: "Laptop" }, entryStore());
    expect(started).toMatchObject({ status: 409, error: expect.stringContaining("certificate changed") });
    expect(middle.requests).toEqual([]);
    expect(middle.bytes).toBe(0);
    expect(servePairing().view().attempt?.state).toBe("waiting-for-code");
  });

  it("swapped only on the claim, after both owners compared matching codes and answered, it reads nothing and this machine issues it nothing", async () => {
    servePairing().open();
    const middle = await middleSwapping((n) => n >= 3);
    const store = entryStore();
    const started = await startPeerPairing({ address: `127.0.0.1:${middle.port}`, serverName: "office", myName: "Laptop" }, store);
    if (!("pairing" in started)) throw new Error(started.error);
    expect(started.pairing.code).toBe(shownCode());
    expect(servePairing().allow("Laptop", shownCode())).toBe("allowed");

    const settled = await confirmAndSettle(started.pairing.id, store);
    expect(settled).toMatchObject({ state: "failed", error: expect.stringContaining("certificate changed") });
    expect(middle.requests).toEqual([]);
    expect(middle.bytes).toBe(0);
    expect(readMcpServeConfig(dir).peers).toEqual([]);
    expect(servePairing().view().attempt?.state).toBe("allowed");
    expect(store.entries.size).toBe(0);
    expect(getSecretsStoreSingleton()!.appHeldVault().get(peerTokenSecretName("office"))).toBeUndefined();
  });
});

describe("the caller's attempts", () => {
  it("pairs only on the home network, never with a public address", async () => {
    await expect(resolvePairTarget("8.8.8.8:7018")).rejects.toThrow(/not on this computer's home network/);
    await expect(resolvePairTarget("169.254.169.254")).rejects.toThrow(/not on this computer's home network/);
    await expect(resolvePairTarget("192.168.1.20/mcp?x=1")).rejects.toThrow(/only the other machine's name or address/);
    expect(await resolvePairTarget("192.168.1.20")).toMatchObject({ address: "192.168.1.20", port: 7018, url: "https://192.168.1.20:7018/mcp" });
  });

  it("a cancel holds when the claim was already out: nothing is kept, and the owner hears the other machine lists a caller with no key", async () => {
    servePairing().open();
    const store = entryStore();
    const started = await startPeerPairing({ address: address(), serverName: "office", myName: "Laptop" }, store);
    if (!("pairing" in started)) throw new Error(started.error);
    servePairing().allow("Laptop", shownCode());
    const settled = new Promise<PeerPairingView>((resolve) => { confirmPeerPairing(started.pairing.id, store, resolve, 10); });
    expect(cancelPeerPairing(started.pairing.id)).toBe(true);
    expect(await settled).toMatchObject({ state: "failed", error: expect.stringContaining("caller with no key") });
    expect(store.entries.size).toBe(0);
    expect(getSecretsStoreSingleton()!.appHeldVault().get(peerTokenSecretName("office"))).toBeUndefined();
    expect(peerPairings().find((p) => p.id === started.pairing.id)?.state).toBe("failed");
  });

  it("one attempt under an entry name at a time, and a few at once", async () => {
    const store = entryStore();
    servePairing().open();
    expect("pairing" in await startPeerPairing({ address: address(), serverName: "office", myName: "Laptop" }, store)).toBe(true);
    servePairing().open();
    expect(await startPeerPairing({ address: address(), serverName: "office", myName: "Laptop" }, store)).toMatchObject({ status: 409, error: expect.stringContaining("already under way") });
    for (const name of ["den", "attic", "garage"]) {
      servePairing().open();
      expect("pairing" in await startPeerPairing({ address: address(), serverName: name, myName: "Laptop" }, store), name).toBe(true);
    }
    servePairing().open();
    expect(await startPeerPairing({ address: address(), serverName: "shed", myName: "Laptop" }, store)).toMatchObject({ status: 429 });
    cancelPeerPairing(peerPairings().find((p) => p.serverName === "den")!.id);
    expect("pairing" in await startPeerPairing({ address: address(), serverName: "shed", myName: "Laptop" }, store)).toBe(true);
  });
});
