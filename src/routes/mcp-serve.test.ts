// The serving routes by who may call them (the owner's answer to Q4): the
// agent may read the status, open a pairing window, revoke, decline and turn
// serving off; the owner alone turns serving or the home network on, Allows,
// approves an app and pairs this machine with another. Every change is
// broadcast, no answer carries a token or its hash, and turning serving on in
// Settings starts the listeners without a restart.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

const fakeServers = vi.hoisted(() => ({ entries: new Map<string, Record<string, unknown>>() }));
vi.mock("../mcp-client/index.js", () => ({
  MCPManager: {
    getInstance: () => ({
      getServers: () => [...fakeServers.entries].map(([name, c]) => ({ name, kind: "remote", url: c.url, connected: false, ...(c.peer ? { peer: { tlsPin: c.tlsPin } } : {}) })),
      addServer: (name: string, config: Record<string, unknown>) => { fakeServers.entries.set(name, config); },
      removeServer: (name: string) => { fakeServers.entries.delete(name); },
      reload: async () => undefined,
    }),
  },
}));

import type { ServerContext } from "../server-context.js";
import type { Role } from "../rbac.js";
import { checkEndpointAccess } from "../rbac.js";
import { getSecretsStoreSingleton, SecretsStore, setSecretsStoreSingleton } from "../secrets.js";
import { readMcpServeConfig, writeMcpServeConfig } from "../mcp-serve/config.js";
import { issuePeerToken } from "../mcp-serve/peer-auth.js";
import { servePairing } from "../mcp-serve/pairing.js";
import { pairingCommitment } from "../mcp-serve/pairing-code.js";
import { localAppRequests } from "../mcp-serve/app-requests.js";
import { servingNow, startServing, stopServing } from "../mcp-serve/serve-runtime.js";
import { recordPeerTurnEnded, recordPeerTurnStarted } from "../mcp-serve/activity.js";
import { peerSessionId } from "../mcp-serve/peer-session.js";
import type { ServedToolRunner } from "../mcp-serve/rpc-server.js";
import { handleMcpServeRoutes, MCP_SERVE_AGENT_ROUTES, MCP_SERVE_OWNER_ROUTES } from "./mcp-serve.js";

let dir: string;
const prevDataDir = process.env.LAX_DATA_DIR;
const prevVault = getSecretsStoreSingleton();
const tools: ServedToolRunner = async () => ({ content: [{ type: "text", text: "ok" }] });

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-routes-"));
  process.env.LAX_DATA_DIR = dir;
  setSecretsStoreSingleton(new SecretsStore(join(dir, "vault")));
  fakeServers.entries.clear();
  chatList = [];
});
afterEach(async () => {
  await stopServing();
  servePairing().close();
  localAppRequests().clear();
  if (prevVault) setSecretsStoreSingleton(prevVault);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

interface Called { status: number; body: Record<string, unknown>; broadcasts: unknown[] }

/** The chat list the panel counts a caller's threads in and marks a thread listed or not. */
let chatList: Array<{ id: string; updatedAt: number; removedAt?: number }> = [];

async function call(method: string, path: string, role: Role, body: unknown = {}): Promise<Called> {
  let status = 0;
  let text = "";
  const res = { writeHead: (s: number) => { status = s; }, setHeader: () => {}, end: (b: string) => { text = b; } } as unknown as ServerResponse;
  const req = { headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } } as unknown as IncomingMessage;
  const broadcastAll = vi.fn();
  const ctx = { dataDir: dir, config: { port: 1 }, broadcastAll, sessionStore: { list: () => chatList } } as unknown as ServerContext;
  const handled = await handleMcpServeRoutes(method, new URL(`http://localhost${path}`), req, res, ctx, role);
  expect(handled, path).toBe(true);
  return { status, body: JSON.parse(text || "{}"), broadcasts: broadcastAll.mock.calls.map((c) => c[0]) };
}

const servingOn = (homeNetwork = true) => writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, homeNetwork }, dir);

/** A pairing attempt at the step where both screens show the code, straight through this machine's side; that code. */
function attemptShowingCode(): string {
  servePairing().open();
  const nonce = "q".repeat(43);
  const committed = servePairing().message({ step: "commit", commitment: pairingCommitment(nonce) }, "AB", () => null);
  servePairing().message({ step: "reveal", attempt: committed.body.attempt, nonce }, "AB", () => null);
  return servePairing().view().attempt!.code!;
}
const BROADCAST = { type: "settings_changed", settings: expect.objectContaining({ mcpServe: true }) };

describe("who may call each serving route", () => {
  it("the agent principal is refused every owner-only route, by RBAC before the route and by the route itself", async () => {
    expect(MCP_SERVE_OWNER_ROUTES.length).toBeGreaterThanOrEqual(5);
    for (const path of MCP_SERVE_OWNER_ROUTES) {
      expect(checkEndpointAccess("agent", "POST", path).allowed, path).toBe(false);
      for (const role of ["agent", "user", "readonly"] as Role[]) {
        const refused = await call("POST", path, role, { enabled: true, homeNetwork: true, name: "Laptop", id: "x", address: "127.0.0.1", server: "x" });
        expect(refused.status, `${role} ${path}`).toBe(403);
        expect(refused.broadcasts).toEqual([]);
      }
    }
    expect(readMcpServeConfig(dir).enabled).toBe(false);
  });

  it("the agent may make every change that narrows who reaches this agent, and read the status; another role may not change anything", async () => {
    for (const path of MCP_SERVE_AGENT_ROUTES) {
      expect(checkEndpointAccess("agent", "POST", path).allowed, path).toBe(true);
      for (const role of ["user", "readonly"] as Role[]) expect((await call("POST", path, role)).status, `${role} ${path}`).toBe(403);
    }
    expect(checkEndpointAccess("agent", "GET", "/api/mcp-serve").allowed).toBe(true);
    servingOn();
    expect((await call("POST", "/api/mcp-serve/pairing/open", "agent")).status).toBe(200);
    expect((await call("POST", "/api/mcp-serve/off", "agent")).status).toBe(200);
    expect(readMcpServeConfig(dir).enabled).toBe(false);
    expect(servePairing().view().open).toBe(false);
  });
});

describe("every change is broadcast", () => {
  it("each agent-or-owner route that succeeds tells every tab", async () => {
    servingOn();
    const peer = issuePeerToken("local-app", "Staff Hub", dir).peer;
    const request = localAppRequests().request({ name: "Other Hub" }).body.request as string;
    fakeServers.entries.set("office", { url: "https://192.168.1.20:7018/mcp", peer: true, tlsPin: "AB" });
    const cases: Array<[string, unknown]> = [
      ["/api/mcp-serve/pairing/open", {}], ["/api/mcp-serve/pairing/close", {}], ["/api/mcp-serve/peers/revoke", { id: peer.id }],
      ["/api/mcp-serve/apps/decline", { id: request }], ["/api/mcp-serve/machines/forget", { server: "office" }],
      ["/api/mcp-serve/off", { homeNetworkOnly: true }], ["/api/mcp-serve/off", {}],
    ];
    for (const [path, body] of cases) {
      const done = await call("POST", path, "agent", body);
      expect(done.status, path).toBe(200);
      expect(done.broadcasts, path).toEqual([BROADCAST]);
    }
    expect(new Set(cases.map(([p]) => p))).toEqual(new Set(MCP_SERVE_AGENT_ROUTES.filter((p) => p !== "/api/mcp-serve/machines/cancel")));
    // Nothing to cancel is refused and broadcasts nothing.
    expect((await call("POST", "/api/mcp-serve/machines/cancel", "agent", { id: "none" })).broadcasts).toEqual([]);
  });

  it("each owner route that succeeds tells every tab, and a refused one does not", async () => {
    const on = await call("POST", "/api/mcp-serve/owner/serving", "operator", { enabled: true, port: await freePort() });
    expect(on.status).toBe(200);
    expect(on.broadcasts).toEqual([BROADCAST]);
    const request = localAppRequests().request({ name: "Staff Hub" }).body.request as string;
    const approved = await call("POST", "/api/mcp-serve/owner/apps/approve", "operator", { id: request, name: "Staff Hub" });
    expect(approved).toMatchObject({ status: 200, broadcasts: [BROADCAST] });
    const noAttempt = await call("POST", "/api/mcp-serve/owner/pairing/allow", "operator", { name: "Laptop" });
    expect(noAttempt).toMatchObject({ status: 409, broadcasts: [] });
    const noPairing = await call("POST", "/api/mcp-serve/owner/machines/confirm", "operator", { id: "none" });
    expect(noPairing).toMatchObject({ status: 404, broadcasts: [] });

    // A paired machine's new address: its pin stays, and the MCP page is told too.
    const pin = Array.from({ length: 32 }, () => "AB").join(":");
    fakeServers.entries.set("office", { url: "https://192.168.1.20:7018/mcp", peer: true, tlsPin: pin, origin: "operator" });
    const moved = await call("POST", "/api/mcp-serve/owner/machines/address", "operator", { server: "office", address: "127.0.0.1:7019" });
    expect(moved).toMatchObject({ status: 200, broadcasts: [{ type: "settings_changed", settings: { mcpServe: true, mcpServers: true } }] });
    expect(fakeServers.entries.get("office")).toMatchObject({ url: "https://127.0.0.1:7019/mcp", peer: true, tlsPin: pin });
    const away = await call("POST", "/api/mcp-serve/owner/machines/address", "operator", { server: "office", address: "8.8.8.8" });
    expect(away).toMatchObject({ status: 400, broadcasts: [] });
    expect(fakeServers.entries.get("office")).toMatchObject({ url: "https://127.0.0.1:7019/mcp" });
  });
});

describe("what the routes take and give", () => {
  it("the status names each caller and never carries a token or its hash", async () => {
    servingOn(false);
    const { peer, token } = issuePeerToken("machine", "Office PC", dir);
    const shown = await call("GET", "/api/mcp-serve", "agent");
    expect(shown.status).toBe(200);
    expect(shown.body.peers).toEqual([{
      id: peer.id, kind: "machine", name: "Office PC", createdAt: peer.createdAt, turnsPerDay: 200,
      turnsToday: 0, threads: 0, threadLimit: 50, refusals: {},
    }]);
    expect(typeof shown.body.thisMachine).toBe("string");
    expect(JSON.stringify(shown.body)).not.toContain(token);
    expect(JSON.stringify(shown.body)).not.toContain(peer.tokenHash);
  });

  it("each caller's row counts its turns today and its threads in the chat list", async () => {
    servingOn(false);
    const { peer } = issuePeerToken("local-app", "Staff Hub", dir);
    expect(recordPeerTurnStarted(peer, { task: "t1", thread: "invoices", messageChars: 10 }, 200)).toBe(true);
    recordPeerTurnEnded(peer, { task: "t1", thread: "invoices", outcome: "done", replyChars: 20 });
    expect(recordPeerTurnStarted(peer, { task: "t2", thread: "stock", messageChars: 10 }, 200)).toBe(true);
    chatList = [{ id: peerSessionId(peer, "invoices"), updatedAt: 2 }, { id: peerSessionId(peer, "stock"), updatedAt: 3, removedAt: 3 }];
    const shown = await call("GET", "/api/mcp-serve", "operator");
    expect(shown.body.peers).toEqual([expect.objectContaining({ id: peer.id, turnsToday: 2, threads: 1, threadLimit: 50 })]);
  });

  it("the activity lists every thread a caller used, with the session that opens it, off the chat list too", async () => {
    servingOn(false);
    const { peer } = issuePeerToken("machine", "Office PC", dir);
    recordPeerTurnStarted(peer, { task: "t1", thread: "invoices", messageChars: 10 }, 200);
    recordPeerTurnEnded(peer, { task: "t1", thread: "invoices", outcome: "failed", replyChars: 0 });
    recordPeerTurnStarted(peer, { task: "t2", thread: "stock", messageChars: 10 }, 200);
    chatList = [{ id: peerSessionId(peer, "invoices"), updatedAt: 2 }];
    const shown = await call("GET", "/api/mcp-serve/activity", "agent");
    expect(shown.status).toBe(200);
    const threads = shown.body.threads as Array<Record<string, unknown>>;
    expect(threads.map((t) => t.thread).sort()).toEqual(["invoices", "stock"]);
    expect(threads.find((t) => t.thread === "invoices")).toMatchObject({ peerId: peer.id, sessionId: peerSessionId(peer, "invoices"), turns: 1, lastOutcome: "failed", listed: true });
    expect(threads.find((t) => t.thread === "stock")).toMatchObject({ sessionId: peerSessionId(peer, "stock"), turns: 1, listed: false });
    expect(threads.find((t) => t.thread === "stock")).not.toHaveProperty("lastOutcome");
    expect(JSON.stringify(shown.body)).not.toContain(peer.tokenHash);
  });

  it("the owner changes a caller's turns a day in Settings (Q6); a bad number or an unknown caller changes nothing", async () => {
    servingOn(false);
    const { peer } = issuePeerToken("machine", "Office PC", dir);
    const set = await call("POST", "/api/mcp-serve/owner/peers/limit", "operator", { id: peer.id, turnsPerDay: 40 });
    expect(set).toMatchObject({ status: 200, broadcasts: [BROADCAST] });
    expect(readMcpServeConfig(dir).peers[0]).toMatchObject({ id: peer.id, turnsPerDay: 40, tokenHash: peer.tokenHash });
    for (const turnsPerDay of [-1, 1.5, "40", 10_001]) {
      expect((await call("POST", "/api/mcp-serve/owner/peers/limit", "operator", { id: peer.id, turnsPerDay })).status, String(turnsPerDay)).toBe(400);
    }
    expect(await call("POST", "/api/mcp-serve/owner/peers/limit", "operator", { id: "nobody", turnsPerDay: 5 })).toMatchObject({ status: 404, broadcasts: [] });
    expect(readMcpServeConfig(dir).peers[0].turnsPerDay).toBe(40);
    expect((await call("POST", "/api/mcp-serve/owner/peers/limit", "agent", { id: peer.id, turnsPerDay: 9999 })).status).toBe(403);
  });

  it("an app that only watches is told apart in the status, a waiting one too, and has no turns to set", async () => {
    servingOn();
    const { peer } = issuePeerToken("local-app", "Agent City", dir, "watch");
    localAppRequests().request({ name: "Wall screen", access: "watch" });
    const shown = await call("GET", "/api/mcp-serve", "agent");
    expect(shown.body.peers).toEqual([expect.objectContaining({ id: peer.id, kind: "local-app", access: "watch" })]);
    expect(shown.body.appRequests).toEqual([expect.objectContaining({ name: "Wall screen", access: "watch", card: expect.stringContaining("wants to watch what your agents are doing") })]);
    expect((await call("POST", "/api/mcp-serve/owner/peers/limit", "operator", { id: peer.id, turnsPerDay: 5 })).status).toBe(409);
    const [waiting] = shown.body.appRequests as Array<{ id: string }>;
    expect((await call("POST", "/api/mcp-serve/owner/apps/approve", "agent", { id: waiting.id, name: "Wall screen" })).status).toBe(403);
    expect((await call("POST", "/api/mcp-serve/peers/revoke", "agent", { id: peer.id })).status).toBe(200);
    expect(readMcpServeConfig(dir).peers).toEqual([]);
  });

  it("a second caller under an approved caller's name is refused, so cards never name two callers alike", async () => {
    servingOn();
    issuePeerToken("machine", "Staff Hub", dir);
    const request = localAppRequests().request({ name: "Staff Hub" }).body.request as string;
    expect((await call("POST", "/api/mcp-serve/owner/apps/approve", "operator", { id: request, name: "Staff Hub" })).status).toBe(409);
    expect((await call("POST", "/api/mcp-serve/owner/apps/approve", "operator", { id: request, name: "Staff Hub (Greg)" })).status).toBe(200);
  });

  it("a name an Allow or an Approve gave a caller that has not claimed yet is taken too", async () => {
    servingOn();
    const code = attemptShowingCode();
    expect((await call("POST", "/api/mcp-serve/owner/pairing/allow", "operator", { name: "Office", code })).status).toBe(200);
    const first = localAppRequests().request({ name: "Office" }).body.request as string;
    expect((await call("POST", "/api/mcp-serve/owner/apps/approve", "operator", { id: first, name: "Office" })).status).toBe(409);
    expect((await call("POST", "/api/mcp-serve/owner/apps/approve", "operator", { id: first, name: "Hub" })).status).toBe(200);
    const second = localAppRequests().request({ name: "Hub too" }).body.request as string;
    expect((await call("POST", "/api/mcp-serve/owner/apps/approve", "operator", { id: second, name: "Hub" })).status).toBe(409);
  });

  it("Allow carries the code the owner's screen showed: another code is refused and changes nothing", async () => {
    servingOn();
    const code = attemptShowingCode();
    const other = code === "000 000" ? "000 001" : "000 000";
    const stale = await call("POST", "/api/mcp-serve/owner/pairing/allow", "operator", { name: "Laptop", code: other });
    expect(stale).toMatchObject({ status: 409, broadcasts: [] });
    expect(String(stale.body.error)).toContain("code changed");
    expect(servePairing().view().attempt?.state).toBe("compare-codes");
    expect((await call("POST", "/api/mcp-serve/owner/pairing/allow", "operator", { name: "Laptop" })).status).toBe(409);
    expect(await call("POST", "/api/mcp-serve/owner/pairing/allow", "operator", { name: "Laptop", code })).toMatchObject({ status: 200, broadcasts: [BROADCAST] });
  });

  it("serving refuses the app's own ports, and the home network a port of its own", async () => {
    expect((await call("POST", "/api/mcp-serve/owner/serving", "operator", { enabled: true, port: 1 })).status).toBe(409);
    expect((await call("POST", "/api/mcp-serve/owner/serving", "operator", { enabled: true, port: 7100, homeNetwork: true, lanPort: 7100 })).status).toBe(409);
    expect((await call("POST", "/api/mcp-serve/owner/serving", "operator", { enabled: "yes" })).status).toBe(400);
    expect(readMcpServeConfig(dir).enabled).toBe(false);
  });

  it("a pairing window opens only while the home network is on", async () => {
    servingOn(false);
    expect((await call("POST", "/api/mcp-serve/pairing/open", "operator")).status).toBe(409);
  });

  it("turning serving and the home network on in Settings starts both listeners, and off closes them, with no restart", async () => {
    await startServing({ refusePorts: [1], dataDir: dir, tools });
    expect(servingNow()).toEqual({ loopback: null, homeNetwork: null });
    const port = await freePort();
    const lanPort = await freePort();
    const on = await call("POST", "/api/mcp-serve/owner/serving", "operator", { enabled: true, port, homeNetwork: true, lanPort });
    expect(on.body.listening).toEqual({ loopback: port, homeNetwork: lanPort });
    const homeOff = await call("POST", "/api/mcp-serve/off", "agent", { homeNetworkOnly: true });
    expect(homeOff.body.listening).toEqual({ loopback: port, homeNetwork: null });
    const off = await call("POST", "/api/mcp-serve/off", "agent");
    expect(off.body.listening).toEqual({ loopback: null, homeNetwork: null });
  });
});
