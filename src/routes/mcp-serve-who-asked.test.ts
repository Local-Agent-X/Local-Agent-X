// A turn another Agent X or an approved app started reaches none of the
// serving routes' changes: every POST to this app's own server is refused to
// such a turn before it is sent (tool-execution/own-server-change-gate.ts),
// so a peer can neither widen nor narrow who reaches this agent, open a
// pairing window, or approve itself. The owner's own clean turn sends them.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchOne } from "../tool-execution/dispatch-one.test-helper.js";
import { createHttpRequestTool } from "../tools/http-request.js";
import { SecurityLayer } from "../security/index.js";
import { getRuntimeConfig } from "../config.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { clearExternalIngestion } from "../data-lineage/external.js";
import { OWNER_TURN, recordTurnStarter, type TurnStarter } from "../session/turn-starter.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { peerStarter } from "../mcp-serve/peer-turn.js";
import { MCP_SERVE_AGENT_ROUTES, MCP_SERVE_OWNER_ROUTES } from "./mcp-serve.js";
import type { ToolResult } from "../types.js";

const own = (path: string): string => `http://127.0.0.1:${getRuntimeConfig().port}${path}`;

let dir: string;
const prevDir = process.env.LAX_DATA_DIR;
const prevKey = process.env.LAX_AUDIT_KEY;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-mcp-serve-who-asked-"));
  process.env.LAX_DATA_DIR = dir;
  process.env.LAX_AUDIT_KEY = "test-mcp-serve-who-asked-key-0123456789";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
});
afterAll(() => {
  stopAriKernel();
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDir;
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

let session: string;
let workspace: string;
let sent: string[];

beforeEach(() => {
  session = `mcp-serve-who-asked-${process.hrtime.bigint().toString(36)}`;
  workspace = mkdtempSync(join(tmpdir(), "lax-mcp-serve-who-asked-ws-"));
  sent = [];
  setSessionProfile(session, "Autonomous");
});
afterEach(() => {
  releaseTurn(session);
  clearSessionProfile(session);
  clearExternalIngestion(session);
  rmSync(workspace, { recursive: true, force: true });
});

function turnStartedBy(starter: TurnStarter): void {
  acquireTurn(session, new AbortController());
  recordTurnStarter(session, starter);
}

function post(path: string): Promise<ToolResult> {
  const tool = { ...createHttpRequestTool(), execute: async (a: Record<string, unknown>) => { sent.push(String(a.url)); return { content: "sent" }; } };
  return dispatchOne(
    { id: `c-${sent.length}-${path}`, name: "http_request", args: { url: own(path), method: "POST", body: "{}" } },
    { toolMap: new Map([["http_request", tool]]), security: new SecurityLayer(workspace, "workspace"), sessionId: session, callContext: "local", onEvent: () => undefined },
  );
}

const EVERY_CHANGE = [...MCP_SERVE_AGENT_ROUTES, ...MCP_SERVE_OWNER_ROUTES];

describe("a turn someone else started, and the serving routes", () => {
  it.each([
    ["another Agent X", peerStarter({ id: "p-1", kind: "machine", name: "Office PC" })],
    ["an app on this computer", peerStarter({ id: "p-2", kind: "local-app", name: "Staff Hub" })],
  ])("%s: every change is refused before it is sent", async (_who, starter) => {
    turnStartedBy(starter);
    for (const path of EVERY_CHANGE) {
      const result = await post(path);
      expect(result.status, path).toBe("blocked");
      expect(result.content, path).toContain(`POST ${path}`);
    }
    expect(sent).toEqual([]);
  });

  it("the owner's own clean turn sends the changes the agent may make (RBAC then refuses the owner-only ones)", async () => {
    for (const path of MCP_SERVE_AGENT_ROUTES) {
      // Each in a turn of its own that has read nothing: an answer read in
      // the turn is outside content, after which a change asks.
      releaseTurn(session);
      clearExternalIngestion(session);
      turnStartedBy(OWNER_TURN);
      expect((await post(path)).content, path).toBe("sent");
    }
    expect(sent).toHaveLength(MCP_SERVE_AGENT_ROUTES.length);
  });
});
