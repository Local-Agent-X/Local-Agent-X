// Boot's caller listeners: serving starts only after the agent origin is up,
// and never takes the UI server's port or an agent origin's. A setting that
// names one of them binds nothing; any other free port is served.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AGENT_ORIGIN_PORT = 47_311;

vi.mock("./agent-origin.js", async () => {
  const { setAgentOriginPort } = await import("../security/layer/agent-origin-port.js");
  return { startAgentOrigin: vi.fn(async () => { setAgentOriginPort(47_311); }) };
});
vi.mock("../mcp-serve/listener.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../mcp-serve/listener.js")>();
  return { ...real, startMcpServing: vi.fn(real.startMcpServing) };
});

import { startCallerListeners } from "./lifecycle.js";
import { startMcpServing, type McpServing } from "../mcp-serve/listener.js";
import { setAgentOriginPort } from "../security/layer/agent-origin-port.js";
import { mcpServeConfigPath } from "../security/layer/mcp-serve-port.js";
import type { AgentOriginDeps } from "./agent-origin.js";

const UI_PORT = 47_310;
let dir: string;
const savedDataDir = process.env.LAX_DATA_DIR;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function serveOn(port: number): void {
  writeFileSync(mcpServeConfigPath(dir), JSON.stringify({ enabled: true, port, peers: [] }));
}

async function boot(): Promise<McpServing | null> {
  const deps = { config: { port: UI_PORT }, publicDir: dir, getCtx: () => ({}) } as unknown as AgentOriginDeps;
  await startCallerListeners(deps);
  const results = vi.mocked(startMcpServing).mock.results;
  return results[results.length - 1].value as Promise<McpServing | null>;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-caller-listeners-"));
  process.env.LAX_DATA_DIR = dir;
  vi.mocked(startMcpServing).mockClear();
});

afterEach(() => {
  setAgentOriginPort(null);
  if (savedDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = savedDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("startCallerListeners", () => {
  it("binds nothing when the setting names the UI server's port", async () => {
    serveOn(UI_PORT);
    expect(await boot()).toBeNull();
    expect(vi.mocked(startMcpServing).mock.calls[0][0].refusePorts).toContain(UI_PORT);
  });

  it("binds nothing when the setting names an agent origin's port, which is known only once the agent origin has started", async () => {
    serveOn(AGENT_ORIGIN_PORT);
    expect(await boot()).toBeNull();
    expect(vi.mocked(startMcpServing).mock.calls[0][0].refusePorts).toContain(AGENT_ORIGIN_PORT);
  });

  it("serves on any other port the setting names", async () => {
    const port = await freePort();
    serveOn(port);
    const listener = await boot();
    try {
      expect(listener?.loopback.port).toBe(port);
    } finally {
      await listener?.close();
    }
  });

  it("puts an app's request to connect to the owner as a card pinned in the inbox", async () => {
    serveOn(UI_PORT);
    await boot();
    const { localAppRequests } = await import("../mcp-serve/app-requests.js");
    const { inboxStore } = await import("../inbox/index.js");
    const asked = localAppRequests().request({ name: "Staff Hub" });
    try {
      const card = inboxStore().list().find((i) => i.key === `mcp-serve-app:${asked.body.request as string}`);
      expect(card).toMatchObject({ kind: "notice", needsYou: true });
      expect(card?.body).toContain("leaves Agent X's protections");
    } finally {
      localAppRequests().clear();
    }
  });
});
