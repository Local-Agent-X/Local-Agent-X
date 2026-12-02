// POST /api/mcp/servers, the Settings add. The owner's ruling: a remote server
// the user adds here is trusted on add — no approval step — and is recorded
// as the operator's, where one the agent adds is always put to the user. The
// add changes what every open tab lists, so it broadcasts settings_changed.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An added server is connected at once; these tests stay off the network, so
// a remote server's transport fails the way an unreachable one does.
vi.mock("../src/mcp-client/http-transport.js", () => ({
  MCPHttpTransport: class {
    onMessage = null;
    onClose = null;
    writable = false;
    running = false;
    async start(): Promise<void> { throw new Error("could not be reached: offline in tests"); }
    send(): void {}
    close(): void {}
  },
}));

import { MCPManager, setSecretLookup } from "../src/mcp-client/index.js";
import { __setMcpSandboxBackendForTests } from "../src/mcp-client/connection.js";
import { handleMcpServerRoutes } from "../src/routes/mcp-servers.js";
import type { ServerContext } from "../src/server-context.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

let dataDir: string;
let broadcasts: unknown[];

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-mcp-add-route-"));
  writeFileSync(join(dataDir, "mcp.json"), JSON.stringify({ servers: {} }));
  MCPManager.getInstance(dataDir);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  broadcasts = [];
  setSecretLookup(() => undefined);
  __setMcpSandboxBackendForTests(null);
});

function context(): ServerContext {
  return { dataDir, broadcastAll: (event: unknown) => { broadcasts.push(event); } } as unknown as ServerContext;
}

async function post(body: unknown) {
  const cap = mockResponse();
  await handleMcpServerRoutes("POST", new URL("http://test/api/mcp/servers"), mockJsonRequest(body), cap.res, context(), "operator");
  return { status: cap.status, body: JSON.parse(cap.body || "{}") as Record<string, unknown> };
}

function stored(name: string): unknown {
  return JSON.parse(readFileSync(join(dataDir, "mcp.json"), "utf8")).servers[name];
}

describe("POST /api/mcp/servers — a remote server", () => {
  it("is added at once as the operator's, and every open tab is told", async () => {
    const r = await post({
      name: "docs",
      url: "https://mcp.example.com/mcp",
      transport: "streamable-http",
      headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" },
    });
    expect(r).toEqual({ status: 200, body: { ok: true, name: "docs" } });
    expect(stored("docs")).toEqual({
      url: "https://mcp.example.com/mcp",
      transport: "streamable-http",
      headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}" },
      disabled: false,
      origin: "operator",
    });
    expect(broadcasts).toEqual([{ type: "settings_changed", settings: { mcpServers: true } }]);
  });

  it("is refused when it carries a paired Agent X's fields: only pairing in Settings writes those", async () => {
    const pin = "AB:".repeat(31) + "AB";
    for (const body of [
      { name: "office", url: "https://192.168.1.20:7443/mcp", peer: true, tlsPin: pin },
      { name: "office", url: "https://192.168.1.20:7443/mcp", tlsPin: pin },
      { name: "office", url: "https://192.168.1.20:7443/mcp", peer: true },
      { name: "office", command: "node", executionMode: "trusted", peer: true },
    ]) {
      const r = await post(body);
      expect(r.status).toBe(400);
      expect(r.body.error).toContain("pairing the two machines in Settings");
    }
    expect(stored("office")).toBeUndefined();
    expect(broadcasts).toEqual([]);
  });

  it("needs no local sandbox, since nothing runs here", async () => {
    __setMcpSandboxBackendForTests(null);
    expect((await post({ name: "nosandbox", url: "https://other.example/mcp" })).status).toBe(200);
    expect(stored("nosandbox")).toMatchObject({ origin: "operator" });
  });

  it("is refused with neither a command nor a url, with both, or over plain http to another machine", async () => {
    const neither = await post({ name: "empty" });
    expect(neither.status).toBe(400);
    expect(String(neither.body.error)).toMatch(/command is required .* or a url/i);
    expect((await post({ name: "both", command: "npx", url: "https://mcp.example.com/mcp", executionMode: "sandboxed" })).status).toBe(400);
    expect((await post({ name: "plain", url: "http://mcp.example.com/mcp" })).status).toBe(400);
    expect(stored("empty")).toBeUndefined();
    expect(stored("both")).toBeUndefined();
    expect(stored("plain")).toBeUndefined();
    expect(broadcasts).toEqual([]);
  });
});

describe("POST /api/mcp/servers — a local server", () => {
  it("is still added as before, and broadcasts too", async () => {
    const r = await post({ name: "local", command: "node", args: ["server.js"], executionMode: "trusted" });
    expect(r.status).toBe(200);
    expect(stored("local")).toEqual({ command: "node", args: ["server.js"], disabled: false, executionMode: "trusted" });
    expect(broadcasts).toHaveLength(1);
  });

  it("still refuses a sandboxed server on a host with no sandbox", async () => {
    expect((await post({ name: "boxed", command: "node", executionMode: "sandboxed" })).status).toBe(409);
  });
});
