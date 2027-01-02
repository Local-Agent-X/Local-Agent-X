// A chat turn the owner commands under Agent in Command reaches the owner's own
// controls the way the owner does from Settings; every other run of the agent,
// and the agent's own leash, stays refused (Peter, 2026-12-15: "my main agent
// should be as free as you when I'm commanding it but not other workers").
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { RBACManager, checkEndpointAccess, getCommandedAgentToken, setCommandedAgentToken, setInternalAgentToken } from "./rbac.js";
import { AGENT_DENIED_ROUTES } from "./rbac-agent-denials.js";
import { authorizeRequest } from "./server/request-auth.js";
import type { LAXConfig } from "./types.js";
import { selfCallAuthHeader } from "./tools/web-egress.js";
import { startingHeaders } from "./tools/http-request-transport.js";
import { getRuntimeConfig } from "./config.js";
import { commandedTurn, inCommand } from "./autonomy/agent-in-command.js";
import { AGENT_IN_COMMAND, saveProfileName } from "./autonomy/profile-store.js";
import { acquireTurn, releaseTurn } from "./session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "./session/turn-starter.js";
import { writeOp } from "./ops/op-store.js";
import type { Op } from "./ops/types.js";

const VOICE_START = "/api/voices/setup/call-system/start";
const open = AGENT_DENIED_ROUTES.filter((r) => r.commanded === "open");
const leash = AGENT_DENIED_ROUTES.filter((r) => r.commanded !== "open");

let dir: string;
const prevDataDir = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-rbac-commanded-"));
  process.env.LAX_DATA_DIR = dir;
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("which routes a commanded turn reaches", () => {
  it("opens the voice system, and only routes marked open", () => {
    expect(open.map((r) => r.prefix)).toEqual(["/api/voices/setup"]);
    expect(checkEndpointAccess("agent", "POST", VOICE_START, { commanded: true }).allowed).toBe(true);
    expect(checkEndpointAccess("agent", "POST", VOICE_START).allowed).toBe(false);
  });

  it("keeps the agent's leash, secrets, egress grants and sends as the user closed even to a commanded turn", () => {
    for (const p of ["/api/security", "/api/tool-policy", "/api/session-policy", "/api/sandbox", "/api/autonomy", "/api/rollback", "/api/mcp", "/api/mcp-serve/owner", "/api/secrets", "/api/tokens", "/api/auth", "/api/ai-connections", "/api/local-runtimes", "/api/whatsapp/send"]) {
      expect(leash.some((r) => r.prefix === p), p).toBe(true);
    }
    for (const r of leash) {
      for (const method of ["GET", "POST"]) {
        expect(checkEndpointAccess("agent", method, `${r.prefix}/x`, { commanded: true }).allowed, `${method} ${r.prefix}`).toBe(false);
      }
    }
  });

  it("opens nothing for another role", () => {
    expect(checkEndpointAccess("user", "GET", "/api/secrets", { commanded: true }).allowed).toBe(false);
  });

  it("tells a run that is refused where the owner does it, and that a commanded turn can", () => {
    const refusal = checkEndpointAccess("agent", "POST", VOICE_START);
    expect(refusal.reason).toContain("Agent in Command");
    expect(refusal.userHint).toContain("Settings → Media → Voice System");
  });
});

function makeReq(token: string): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = "POST";
  req.url = VOICE_START;
  req.headers = { authorization: `Bearer ${token}` };
  (req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: "127.0.0.1" };
  return req;
}
function makeRes(): ServerResponse & { _status: number } {
  const res = new EventEmitter() as unknown as ServerResponse & { _status: number };
  res._status = 0;
  (res as unknown as { writeHead: (s: number) => unknown }).writeHead = (s: number) => { res._status = s; return res; };
  (res as unknown as { end: () => unknown }).end = () => res;
  return res;
}

describe("the server tells the two agent tokens apart", () => {
  it("lets the commanded token reach the voice system, refuses the agent token, and keeps neither on disk", () => {
    const rbac = new RBACManager(dir, "operator-token");
    const config = { authToken: "operator-token" } as unknown as LAXConfig;
    const url = new URL(`http://127.0.0.1:7007${VOICE_START}`);
    const commandedRes = makeRes();
    expect(authorizeRequest("POST", url, makeReq(rbac.getCommandedAgentToken()), commandedRes, config, rbac)).toEqual({ handled: false, role: "agent" });
    const agentRes = makeRes();
    expect(authorizeRequest("POST", url, makeReq(rbac.getInternalAgentToken()), agentRes, config, rbac)).toEqual({ handled: true, role: "agent" });
    expect(agentRes._status).toBe(403);
    const leashRes = makeRes();
    authorizeRequest("POST", new URL("http://127.0.0.1:7007/api/sandbox"), makeReq(rbac.getCommandedAgentToken()), leashRes, config, rbac);
    expect(leashRes._status).toBe(403);
    expect(rbac.getCommandedAgentToken()).not.toBe(rbac.getInternalAgentToken());
    const onDisk = readFileSync(join(dir, "tokens.json"), "utf-8");
    expect(onDisk).not.toContain("commanded-agent");
    expect(onDisk).not.toContain("internal-agent");
  });
});

describe("which credential a self-call carries", () => {
  const own = () => `http://127.0.0.1:${getRuntimeConfig().port}${VOICE_START}`;
  afterEach(() => { setCommandedAgentToken(null); setInternalAgentToken(null); });

  it("a commanded call carries the commanded token, any other the agent token", async () => {
    setInternalAgentToken("agent-t");
    setCommandedAgentToken("commanded-t");
    expect(await selfCallAuthHeader(own(), { commanded: true })).toEqual({ Authorization: "Bearer commanded-t" });
    expect(await selfCallAuthHeader(own())).toEqual({ Authorization: "Bearer agent-t" });
    expect(await selfCallAuthHeader("https://example.com/", { commanded: true })).toBeNull();
  });

  it("an execution worker, which holds no commanded token, sends the agent token whatever the call claims", async () => {
    setInternalAgentToken("agent-t");
    expect(getCommandedAgentToken()).toBeNull();
    expect(await selfCallAuthHeader(own(), { commanded: true })).toEqual({ Authorization: "Bearer agent-t" });
  });
});

describe("which turns are commanded", () => {
  const session = `commanded-${process.pid}`;
  beforeEach(() => {
    saveProfileName("Safe");
    saveProfileName(AGENT_IN_COMMAND, true);
  });
  afterEach(() => releaseTurn(session));

  function ownerTurn(): void {
    acquireTurn(session, new AbortController());
    recordTurnStarter(session, OWNER_TURN);
  }

  it("the owner's chat turn with the mode on, and http_request's self-call from it carries the commanded token", async () => {
    ownerTurn();
    expect(commandedTurn({ sessionId: session, callContext: "local" })).toBe(true);
    setInternalAgentToken("agent-t");
    setCommandedAgentToken("commanded-t");
    try {
      const own = `http://127.0.0.1:${getRuntimeConfig().port}${VOICE_START}`;
      expect((await startingHeaders(own, {}, { sessionId: session, callContext: "local" })).selfAuth).toEqual({ Authorization: "Bearer commanded-t" });
      expect((await startingHeaders(own, {}, { sessionId: session, callContext: "cron" })).selfAuth).toEqual({ Authorization: "Bearer agent-t" });
      expect((await startingHeaders(own, {})).selfAuth).toEqual({ Authorization: "Bearer agent-t" });
    } finally {
      setCommandedAgentToken(null);
      setInternalAgentToken(null);
    }
  });

  it("not with the mode off", () => {
    ownerTurn();
    saveProfileName("Autonomous");
    expect(commandedTurn({ sessionId: session, callContext: "local" })).toBe(false);
  });

  it("not another sender's turn, and not a chat call with no turn on record", () => {
    acquireTurn(session, new AbortController());
    recordTurnStarter(session, { who: "other", by: "a WhatsApp contact" });
    expect(commandedTurn({ sessionId: session, callContext: "local" })).toBe(false);
    releaseTurn(session);
    expect(commandedTurn({ sessionId: "no-turn-here", callContext: "local" })).toBe(false);
  });

  it("never a scheduled job, a background worker or an API run, even where the mode answers its cards", () => {
    writeOp({
      id: "op_nightly", type: "scheduled_mission", task: "nightly", contextPack: {} as Op["contextPack"], lane: "background",
      retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private",
      status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
    } as Op);
    expect(inCommand({ operationId: "op_nightly", callContext: "cron" })).toBe(true);
    ownerTurn();
    for (const callContext of ["cron", "delegated", "api"] as const) {
      expect(commandedTurn({ sessionId: session, callContext }), callContext).toBe(false);
    }
    expect(commandedTurn({ sessionId: session })).toBe(false);
  });
});
