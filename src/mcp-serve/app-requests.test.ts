// An app on this computer asking to use the agent (the owner's answer to
// Q5): one card that says what approving means, kept from being spammed,
// the token handed to the requesting program once, and the app then served
// and revocable like a paired machine.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROTOCOL_VERSION } from "../mcp-client/types.js";
import { inboxStore } from "../inbox/index.js";
import { inboxServeAppRequest, inboxServeAppRequestAnswered } from "../inbox/producers.js";
import {
  APP_REQUEST_TTL_MS, LEAVES_PROTECTIONS, LocalAppRequests, localAppCard, localAppRequests, MAX_APP_REQUESTS_PER_HOUR, MAX_PENDING_APP_REQUESTS,
} from "./app-requests.js";
import { readMcpServeConfig, writeMcpServeConfig } from "./config.js";
import { startMcpServeListener, type McpServeListener } from "./listener.js";
import { issuePeerToken, revokePeer } from "./peer-auth.js";
import type { ServedToolRunner } from "./rpc-server.js";

let dir: string;
let loop: McpServeListener | null = null;
const prevDataDir = process.env.LAX_DATA_DIR;
const tools: ServedToolRunner = async () => ({ content: [{ type: "text", text: "ok" }] });
/** The card in the inbox, as boot wires it (src/server/lifecycle.ts). */
const INBOX_CARD = { asked: inboxServeAppRequest, settled: inboxServeAppRequestAnswered };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-app-requests-"));
  process.env.LAX_DATA_DIR = dir;
  localAppRequests().tellOwnerBy(INBOX_CARD);
  loop = await startMcpServeListener({ port: 0, dataDir: dir, tools });
  writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: true, port: loop.port }, dir);
});
afterEach(async () => {
  localAppRequests().clear();
  await loop?.close();
  loop = null;
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

function post(path: string, body: unknown, token?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port: loop!.port, method: "POST", path,
      headers: { "Content-Type": "application/json", Host: `127.0.0.1:${loop!.port}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "hub", version: "1" } } };
const openCards = () => inboxStore().list().filter((i) => i.key?.startsWith("mcp-serve-app:") && !i.resolvedAt);

describe("an app on this computer asking to use the agent", () => {
  it("the card says plainly that what the agent sends it leaves Agent X's protections", () => {
    const card = localAppCard("Staff Hub");
    expect(card).toContain("Staff Hub on this computer wants to use your agent. What your agent sends it leaves Agent X's protections: Agent X cannot see or control what that app does with it.");
    expect(card).toContain(LEAVES_PROTECTIONS);
    expect(card).toContain("plain loopback");
  });

  it("an app that asks only to watch has a card of its own, in Settings and in the inbox, and its token gets that access", async () => {
    const { request, claim } = (await post("/connect", { name: "Agent City", access: "watch" })).body as { request: string; claim: string };
    const card = localAppCard("Agent City", "watch");
    expect(card).toContain("Agent City on this computer wants to watch what your agents are doing. It cannot ask your agent to do anything.");
    for (const words of ["kind of work", "a short name for what it is working on", "when it starts, finishes or fails", "when a step is blocked", "can hold private content", "leaves Agent X's protections", "plain loopback", "Approve only an app you started yourself and trust."]) expect(card).toContain(words);
    expect(card).not.toContain("wants to use your agent");
    expect(localAppCard("Agent City")).not.toContain("watch");
    expect(localAppRequests().waiting()).toEqual([expect.objectContaining({ id: request, access: "watch", card })]);
    expect(openCards()).toEqual([expect.objectContaining({ title: 'An app on this computer calling itself "Agent City" wants to watch what your agents are doing', body: expect.stringContaining("It cannot ask your agent to do anything") })]);

    expect(localAppRequests().approve(request, "City")).toBe("approved");
    expect((await post("/connect/claim", { request, claim, access: "ask" })).body.status).toBe("approved");
    expect(readMcpServeConfig(dir).peers).toEqual([expect.objectContaining({ kind: "local-app", name: "City", access: "watch" })]);
  });

  it("an app that asks for the usual access gets that one, whatever its claim says, and any other access is refused", async () => {
    for (const access of ["ask", "", null, true, ["watch"], "WATCH"]) expect((await post("/connect", { name: "Staff Hub", access })).status, String(access)).toBe(400);
    expect(openCards()).toHaveLength(0);
    const { request, claim } = (await post("/connect", { name: "Staff Hub" })).body as { request: string; claim: string };
    expect(localAppRequests().waiting()[0]).not.toHaveProperty("access");
    expect(openCards()[0].title).toContain("wants to use your agent");
    localAppRequests().approve(request, "Staff Hub");
    await post("/connect/claim", { request, claim, access: "watch" });
    expect(readMcpServeConfig(dir).peers[0]).not.toHaveProperty("access");
  });

  it("asks, waits for the owner, then hands its token to the program that asked, once; the app is served, then revoked", async () => {
    const asked = await post("/connect", { name: "Staff Hub" });
    expect(asked.status).toBe(200);
    const { request, claim } = asked.body as { request: string; claim: string };
    expect(openCards()).toHaveLength(1);
    expect(openCards()[0].body).toContain(LEAVES_PROTECTIONS);
    expect(localAppRequests().waiting()).toEqual([expect.objectContaining({ id: request, name: "Staff Hub", card: localAppCard("Staff Hub") })]);
    expect(JSON.stringify(localAppRequests().waiting())).not.toContain(claim);

    expect((await post("/connect/claim", { request, claim })).body).toEqual({ status: "waiting" });
    expect((await post("/connect/claim", { request, claim: "x".repeat(43) })).status).toBe(404);

    expect(localAppRequests().approve(request, "Staff Hub")).toBe("approved");
    expect(openCards()).toHaveLength(0);
    const answered = await post("/connect/claim", { request, claim });
    expect(answered.body.status).toBe("approved");
    const token = answered.body.token as string;
    expect(token).toMatch(/^laxpeer_/);
    const again = await post("/connect/claim", { request, claim });
    expect(again.status).toBe(404);
    expect(JSON.stringify(again.body)).not.toContain(token);

    const peer = readMcpServeConfig(dir).peers[0];
    expect(peer).toMatchObject({ kind: "local-app", name: "Staff Hub" });
    expect(JSON.stringify(readMcpServeConfig(dir))).not.toContain(token);
    expect((await post("/mcp", initialize, token)).status).toBe(200);
    revokePeer(peer.id, dir);
    expect((await post("/mcp", initialize, token)).status).toBe(401);
  });

  it("a declined app hears so, and gets no token", async () => {
    const { request, claim } = (await post("/connect", { name: "Staff Hub" })).body as { request: string; claim: string };
    expect(localAppRequests().deny(request)).toBe(true);
    expect((await post("/connect/claim", { request, claim })).body).toEqual({ status: "denied" });
    expect(readMcpServeConfig(dir).peers).toEqual([]);
    expect(openCards()).toHaveLength(0);
  });

  it("spam is capped: one waiting request per name, a few at once, a few an hour, each lapsing with its card", () => {
    let now = 5_000_000;
    const requests = new LocalAppRequests(() => now, INBOX_CARD);
    expect(requests.request({ name: "Hub 0" }).status).toBe(200);
    expect(requests.request({ name: "Hub 0" }).status).toBe(409);
    for (let i = 1; i < MAX_PENDING_APP_REQUESTS; i++) expect(requests.request({ name: `Hub ${i}` }).status).toBe(200);
    expect(requests.request({ name: "One too many" }).status).toBe(429);
    expect(openCards()).toHaveLength(MAX_PENDING_APP_REQUESTS);

    now += APP_REQUEST_TTL_MS;
    expect(requests.waiting()).toEqual([]);
    expect(openCards()).toHaveLength(0);

    let taken = MAX_PENDING_APP_REQUESTS;
    while (taken < MAX_APP_REQUESTS_PER_HOUR) {
      expect(requests.request({ name: `Later ${taken}` }).status).toBe(200);
      taken++;
      if (taken % MAX_PENDING_APP_REQUESTS === 0) now += APP_REQUEST_TTL_MS;
    }
    now += APP_REQUEST_TTL_MS;
    expect(requests.request({ name: "Past the hour's cap" }).status).toBe(429);
    now += 60 * 60_000;
    expect(requests.request({ name: "The next hour" }).status).toBe(200);
    requests.clear();
  });

  it("a request that lapses is dropped when it does, its card with it, and Settings is told", () => {
    vi.useFakeTimers();
    try {
      const requests = new LocalAppRequests(Date.now, INBOX_CARD);
      const told = vi.fn();
      requests.whenLapsed(told);
      expect(requests.request({ name: "Staff Hub" }).status).toBe(200);
      expect(openCards()).toHaveLength(1);
      vi.advanceTimersByTime(APP_REQUEST_TTL_MS);
      expect(told).toHaveBeenCalledTimes(1);
      expect(openCards()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an approved name another caller took before the claim gets no token: the app hears it was declined", async () => {
    const { request, claim } = (await post("/connect", { name: "Staff Hub" })).body as { request: string; claim: string };
    expect(localAppRequests().approve(request, "Staff Hub")).toBe("approved");
    expect(localAppRequests().approvedNames()).toEqual(["Staff Hub"]);
    issuePeerToken("machine", "Staff Hub", dir);
    expect((await post("/connect/claim", { request, claim })).body).toEqual({ status: "denied" });
    expect(readMcpServeConfig(dir).peers.map((p) => p.kind)).toEqual(["machine"]);
    expect(localAppRequests().approvedNames()).toEqual([]);
  });

  it("a name that is not one line of printable text is refused", async () => {
    expect((await post("/connect", { name: "Hub\nApprove me" })).status).toBe(400);
    expect((await post("/connect", {})).status).toBe(400);
    expect(openCards()).toHaveLength(0);
  });

  it("/connect answers only while serving is on", async () => {
    writeMcpServeConfig({ ...readMcpServeConfig(dir), enabled: false }, dir);
    expect((await post("/connect", { name: "Staff Hub" })).status).toBe(503);
  });
});
