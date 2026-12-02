// Pairing two Agent X machines over real sockets, this machine's side (B):
// it serves the home network over TLS and opens a window; a caller (A,
// mcp-client/peer-pairing.ts, whose own tests are beside it) commits, reveals,
// shows the code, and claims the token once both owners answered. The code
// covers the pin; a window takes one attempt; `/pair` is 404 outside one,
// before its body is read; a replayed message is refused; a wrong attempt id
// of any script is a plain 404; Allow is for the code the owner saw; a name
// taken by the claim gets no token; the flood guard on the home network holds
// whatever the request carries, and on this computer's listener one app's
// refusals never lock another out; what runs out is dropped when it does; the
// token appears once, in the claim's answer, and nowhere else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import type { PeerCertificate } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROTOCOL_VERSION, type MCPServerConfig } from "../mcp-client/types.js";
import { cancelPeerPairing, confirmPeerPairing, forgetPairedMachine, peerPairings, peerTokenSecretName, startPeerPairing, type PeerEntryStore, type PeerPairingView } from "../mcp-client/peer-pairing.js";
import { postPairMessage, resolvePairTarget, type PairTarget } from "../mcp-client/peer-pairing-exchange.js";
import { storedMcpServerProblem } from "../mcp-client/remote-config.js";
import { getSecretsStoreSingleton, SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { makeServeCertificate, serveCertificate } from "./cert.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { startMcpServeListener, type McpServeListener } from "./listener.js";
import { issuePeerToken, revokePeer } from "./peer-auth.js";
import { pairingCode, pairingCommitment } from "./pairing-code.js";
import { PAIRING_FINISH_MS, PAIRING_WINDOW_MS, ServePairing, servePairing } from "./pairing.js";
import type { ServedToolRunner } from "./rpc-server.js";

let dir: string;
let lan: McpServeListener | null = null;
let loop: McpServeListener | null = null;
const prevDataDir = process.env.LAX_DATA_DIR;
const prevVault = getSecretsStoreSingleton();
const tools: ServedToolRunner = async () => ({ content: [{ type: "text", text: "ok" }] });

/** A in memory: the MCP entries pairing writes. */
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
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-pairing-"));
  process.env.LAX_DATA_DIR = dir;
  setSecretsStoreSingleton(new SecretsStore(join(dir, "vault")));
  lan = await startMcpServeListener({ port: 0, dataDir: dir, tools, tls: serveCertificate(dir) });
  loop = await startMcpServeListener({ port: 0, dataDir: dir, tools });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: loop.port, homeNetwork: true, lanPort: lan.port }, dir);
});
afterEach(async () => {
  for (const p of peerPairings()) cancelPeerPairing(p.id);
  servePairing().close();
  await lan?.close();
  await loop?.close();
  lan = loop = null;
  if (prevVault) setSecretsStoreSingleton(prevVault);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const address = () => `127.0.0.1:${lan!.port}`;
const pairs = async (store = entryStore()) => startPeerPairing({ address: address(), serverName: "office", myName: "Laptop" }, store);
/** The owner's Allow for the code their screen shows. */
const allowShown = (name = "Laptop") => servePairing().allow(name, servePairing().view().attempt?.code ?? "");

/** Confirms on A, and the pairing as it settled. */
function confirmAndSettle(id: string, store: PeerEntryStore): Promise<PeerPairingView> {
  return new Promise((resolve) => { confirmPeerPairing(id, store, resolve, 10); });
}

/** An initialize over TLS with `token`, checking the pin it is shown. */
function initialize(port: number, token: string): Promise<{ status: number; pin: string }> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: "127.0.0.1", port, method: "POST", path: "/mcp", rejectUnauthorized: false,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Host: `office-pc.local:${port}` },
    }, (res) => {
      const pin = (res.socket as unknown as { getPeerCertificate(): PeerCertificate }).getPeerCertificate().fingerprint256;
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, pin }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** A raw post to the home network listener, with any headers and a body of any size; the status. */
function postLan(path: string, body: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: "127.0.0.1", port: lan!.port, method: "POST", path, rejectUnauthorized: false, headers: { Host: `office-pc.local:${lan!.port}`, "Content-Type": "application/json", ...headers } },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.end(body);
  });
}

/** A post to the home network listener that declares a body of `length` bytes and sends one; the status it is answered with. */
function postLanDeclaring(path: string, length: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({ host: "127.0.0.1", port: lan!.port, method: "POST", path, rejectUnauthorized: false, headers: { Host: `office-pc.local:${lan!.port}`, "Content-Type": "application/json", "Content-Length": String(length) } },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); req.destroy(); });
    req.on("error", (e) => { if (!req.destroyed) reject(e); });
    req.write("{");
  });
}

/** A post to this computer's listener. */
function postLoopback(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: loop!.port, method: "POST", path, headers: { "Content-Type": "application/json", Host: `127.0.0.1:${loop!.port}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** Commit and reveal straight to the listener; the attempt id and the pin. */
async function commitAndReveal(target: PairTarget, nonce: string): Promise<{ attempt: string; pin: string }> {
  const committed = await postPairMessage(target, { step: "commit", commitment: pairingCommitment(nonce), name: "Laptop" });
  const attempt = committed.body.attempt as string;
  expect((await postPairMessage(target, { step: "reveal", attempt, nonce }, committed.pin)).status).toBe(200);
  return { attempt, pin: committed.pin };
}

describe("pairing another Agent X", () => {
  it("both screens show the same code; after Allow and the caller's confirm, the caller keeps the token, which this machine serves", async () => {
    servePairing().open();
    const store = entryStore();
    const started = await pairs(store);
    if (!("pairing" in started)) throw new Error(started.error);
    const shown = servePairing().view();
    expect(shown.attempt?.state).toBe("compare-codes");
    expect(shown.attempt?.callerName).toBe("Laptop");
    expect(started.pairing.code).toMatch(/^\d{3} \d{3}$/);
    expect(started.pairing.code).toBe(shown.attempt?.code);
    expect(started.pairing.pin).toBe(serveCertificate(dir).pin);

    expect(allowShown()).toBe("allowed");
    const settled = await confirmAndSettle(started.pairing.id, store);
    expect(settled.state).toBe("paired");

    const entry = store.entries.get("office") as unknown as Record<string, unknown>;
    expect(entry).toMatchObject({ url: `https://${address()}/mcp`, peer: true, tlsPin: serveCertificate(dir).pin, origin: "operator" });
    expect(storedMcpServerProblem(entry)).toBeNull();
    const token = getSecretsStoreSingleton()!.appHeldVault().get(peerTokenSecretName("office", serveCertificate(dir).pin))!;
    expect(token).toMatch(/^laxpeer_/);
    expect(JSON.stringify(entry)).not.toContain(token);
    // Kept where no tool or route that takes a model's name reaches it.
    expect(getSecretsStoreSingleton()!.get(peerTokenSecretName("office", serveCertificate(dir).pin))).toBeUndefined();

    const peer = readMcpServeConfig(dir).peers.find((p) => p.name === "Laptop")!;
    expect(peer.kind).toBe("machine");
    expect(await initialize(lan!.port, token)).toMatchObject({ status: 200, pin: serveCertificate(dir).pin });
    expect(servePairing().view()).toEqual({ open: false });
  });

  it("the code covers the pin: the same nonces under another certificate give another code", () => {
    const a = "a".repeat(43);
    const b = "b".repeat(43);
    expect(pairingCode(a, b, serveCertificate(dir).pin)).not.toBe(pairingCode(a, b, makeServeCertificate().pin));
    expect(pairingCode(a, b, "ab:cd")).toBe(pairingCode(a, b, "AB:CD"));
  });

  it("a window takes one attempt: a second machine, or the same one again, finds no window", async () => {
    servePairing().open();
    expect("pairing" in await pairs()).toBe(true);
    const second = await startPeerPairing({ address: address(), serverName: "office2", myName: "Laptop" }, entryStore());
    expect(second).toMatchObject({ status: 409 });
    expect((second as { error: string }).error).toContain("no pairing window open");
  });

  it("/pair is 404 before a window opens, after it closes, and after it runs out", async () => {
    const target = await resolvePairTarget(address());
    const commit = () => postPairMessage(target, { step: "commit", commitment: pairingCommitment("n".repeat(43)), name: "Laptop" });
    expect((await commit()).status).toBe(404);
    servePairing().open();
    servePairing().close();
    expect((await commit()).status).toBe(404);

    let now = 1_000_000;
    const pairing = new ServePairing(() => now);
    pairing.open();
    now += PAIRING_WINDOW_MS;
    expect(pairing.message({ step: "commit", commitment: pairingCommitment("n".repeat(43)) }, "AB", () => "t")).toMatchObject({ status: 404 });
  });

  it("with no window open, /pair is 404 before its body is read; with one open, a body past the small cap is refused", async () => {
    expect(await postLanDeclaring("/pair", 64 * 1024)).toBe(404);
    servePairing().open();
    expect(await postLanDeclaring("/pair", 8 * 1024)).toBe(413);
  });

  it("a replayed commit, reveal or claim is refused, and the token is handed out once", async () => {
    servePairing().open();
    const target = await resolvePairTarget(address());
    const nonce = "q".repeat(43);
    const commit = { step: "commit", commitment: pairingCommitment(nonce), name: "Laptop" };
    const committed = await postPairMessage(target, commit);
    expect(committed.status).toBe(200);
    expect((await postPairMessage(target, commit)).status).toBe(404);
    const reveal = { step: "reveal", attempt: committed.body.attempt, nonce };
    expect((await postPairMessage(target, reveal, committed.pin)).status).toBe(200);
    expect((await postPairMessage(target, reveal, committed.pin)).status).toBe(404);
    const claim = { step: "claim", attempt: committed.body.attempt };
    expect((await postPairMessage(target, claim, committed.pin)).body).toEqual({ status: "waiting" });
    allowShown();
    const issued = await postPairMessage(target, claim, committed.pin);
    expect(issued.body.status).toBe("allowed");
    const replayed = await postPairMessage(target, claim, committed.pin);
    expect(replayed.status).toBe(404);
    expect(JSON.stringify(replayed.body)).not.toContain(issued.body.token as string);
  });

  it("a wrong attempt id of any script or length is a plain 404, and the attempt lives on", async () => {
    servePairing().open();
    const target = await resolvePairTarget(address());
    const { pin } = await commitAndReveal(target, "q".repeat(43));
    for (const attempt of ["é".repeat(32), "x".repeat(32), "", "€", 7]) {
      expect((await postPairMessage(target, { step: "claim", attempt }, pin)).status, String(attempt)).toBe(404);
    }
    expect(servePairing().view().attempt?.state).toBe("compare-codes");
  });

  it("a revealed nonce that is not the committed one ends the attempt", async () => {
    servePairing().open();
    const target = await resolvePairTarget(address());
    const committed = await postPairMessage(target, { step: "commit", commitment: pairingCommitment("q".repeat(43)) });
    const wrong = await postPairMessage(target, { step: "reveal", attempt: committed.body.attempt, nonce: "r".repeat(43) }, committed.pin);
    expect(wrong.status).toBe(403);
    expect((await postPairMessage(target, { step: "reveal", attempt: committed.body.attempt, nonce: "q".repeat(43) }, committed.pin)).status).toBe(404);
    expect(servePairing().view()).toEqual({ open: false });
  });

  it("Allow waits for the code; Deny is heard by the caller, which keeps nothing", async () => {
    servePairing().open();
    expect(servePairing().allow("Laptop", "123 456")).toBe("no-attempt");
    const store = entryStore();
    const started = await pairs(store);
    if (!("pairing" in started)) throw new Error(started.error);
    expect(allowShown("bad\nname")).toBe("bad-name");
    servePairing().deny();
    const settled = await confirmAndSettle(started.pairing.id, store);
    expect(settled).toMatchObject({ state: "failed", error: "The other machine's owner declined." });
    expect(store.entries.size).toBe(0);
    expect(readMcpServeConfig(dir).peers).toEqual([]);
  });

  it("Allow is for the code the owner saw: an attempt that replaced it is not allowed by that click", async () => {
    servePairing().open();
    const target = await resolvePairTarget(address());
    await commitAndReveal(target, "a".repeat(43));
    const seen = servePairing().view().attempt!.code!;
    // The window opened again and a second machine's attempt took it (its code differs from the
    // one the owner saw; this machine's nonce is random, so a rare collision is tried again).
    let second: { attempt: string; pin: string };
    let tries = 0;
    do {
      servePairing().open();
      second = await commitAndReveal(target, String.fromCharCode(98 + tries++).repeat(43));
    } while (servePairing().view().attempt!.code === seen && tries < 3);
    expect(servePairing().allow("Laptop", seen)).toBe("code-changed");
    expect((await postPairMessage(target, { step: "claim", attempt: second.attempt }, second.pin)).body).toEqual({ status: "waiting" });
    expect(readMcpServeConfig(dir).peers).toEqual([]);
    const current = servePairing().view().attempt!.code!;
    expect(servePairing().allow("Laptop", current.replace(" ", ""))).toBe("allowed");
  });

  it("a name an approved caller took before the claim gets no token: the caller hears it was declined", async () => {
    servePairing().open();
    const store = entryStore();
    const started = await pairs(store);
    if (!("pairing" in started)) throw new Error(started.error);
    expect(allowShown("Office")).toBe("allowed");
    issuePeerToken("local-app", "Office", dir);
    const settled = await confirmAndSettle(started.pairing.id, store);
    expect(settled).toMatchObject({ state: "failed", error: "The other machine's owner declined." });
    expect(readMcpServeConfig(dir).peers.map((p) => p.name)).toEqual(["Office"]);
    expect(store.entries.size).toBe(0);
  });

  it("each listener answers its own way in: /pair only on the home network's, /connect only on this computer's", async () => {
    servePairing().open();
    expect((await postLoopback("/pair", { step: "commit", commitment: pairingCommitment("q".repeat(43)) })).status).toBe(404);
    expect(servePairing().view().open).toBe(true);
    expect(await postLan("/connect", JSON.stringify({ name: "Staff Hub" }))).toBe(404);
  });

  it("the token never reaches a log line or an answer after the one that issued it", async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    const spies = [vi.spyOn(console, "log").mockImplementation(capture), vi.spyOn(console, "error").mockImplementation(capture), vi.spyOn(console, "warn").mockImplementation(capture), vi.spyOn(console, "info").mockImplementation(capture)];
    try {
      servePairing().open();
      const store = entryStore();
      const started = await pairs(store);
      if (!("pairing" in started)) throw new Error(started.error);
      allowShown();
      const settled = await confirmAndSettle(started.pairing.id, store);
      const token = getSecretsStoreSingleton()!.appHeldVault().get(peerTokenSecretName("office", serveCertificate(dir).pin))!;
      expect(token).toBeTruthy();
      for (const shown of [JSON.stringify(settled), JSON.stringify(servePairing().view()), JSON.stringify(readMcpServeConfig(dir)), ...lines]) {
        expect(shown).not.toContain(token);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("revoke on either side stops access: this machine drops the peer, the caller drops its entry and token", async () => {
    servePairing().open();
    const store = entryStore();
    const started = await pairs(store);
    if (!("pairing" in started)) throw new Error(started.error);
    allowShown();
    await confirmAndSettle(started.pairing.id, store);
    const vault = getSecretsStoreSingleton()!.appHeldVault();
    const token = vault.get(peerTokenSecretName("office", serveCertificate(dir).pin))!;
    expect((await initialize(lan!.port, token)).status).toBe(200);

    expect(revokePeer(readMcpServeConfig(dir).peers[0].id, dir)).toBe(true);
    expect((await initialize(lan!.port, token)).status).toBe(401);

    expect(await forgetPairedMachine("office", store)).toBe(true);
    expect(store.entries.has("office")).toBe(false);
    expect(vault.get(peerTokenSecretName("office", serveCertificate(dir).pin))).toBeUndefined();
    expect(await forgetPairedMachine("office", store)).toBe(false);
  });
});

describe("the flood guard on the ways in", () => {
  it("on the home network, a locked-out source is refused /pair and /connect/claim whatever bearer it carries", async () => {
    for (let i = 0; i < 10; i++) expect(await postLan("/pair", "{}")).toBe(404);
    const madeUp = { Authorization: `Bearer laxpeer_${"A".repeat(43)}` };
    expect(await postLan("/pair", "{}")).toBe(429);
    for (let i = 0; i < 5; i++) {
      expect(await postLan("/pair", "{}", madeUp)).toBe(429);
      expect(await postLan("/connect/claim", "{}", madeUp)).toBe(429);
    }
  });

  it("on this computer's listener, one app's refused claims never lock another app out of /connect", async () => {
    for (let i = 0; i < 15; i++) expect((await postLoopback("/connect/claim", { request: "lapsed", claim: "x".repeat(43) })).status).toBe(404);
    expect((await postLoopback("/connect", { name: "Other Hub" })).status).toBe(200);
  });
});

describe("what runs out is dropped when it does", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("a window, and then an attempt, that run out are dropped at their deadline and Settings is told", () => {
    vi.useFakeTimers();
    const pairing = new ServePairing();
    const told = vi.fn();
    pairing.whenLapsed(told);
    pairing.open();
    vi.advanceTimersByTime(PAIRING_WINDOW_MS);
    expect(told).toHaveBeenCalledTimes(1);

    pairing.open();
    expect(pairing.message({ step: "commit", commitment: pairingCommitment("q".repeat(43)) }, "AB", () => "t").status).toBe(200);
    vi.advanceTimersByTime(PAIRING_FINISH_MS);
    expect(told).toHaveBeenCalledTimes(2);
    expect(pairing.view()).toEqual({ open: false });
  });
});
