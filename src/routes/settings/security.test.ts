// The history and audit-log exports, reached through the settings dispatcher:
// a handler that is imported but not listed there answers 404.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ServerContext } from "../../server-context.js";
import { handleSettingsRoutes } from "./index.js";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "lax-export-route-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

async function get(path: string, ctx: Partial<ServerContext>): Promise<{ handled: boolean; status: number; body: string }> {
  let status = 0;
  let body = "";
  const res = {
    writeHead: (s: number) => { status = s; return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    end: (b?: string) => { body = b ?? ""; return res; },
    headersSent: false,
  } as unknown as ServerResponse;
  const req = { headers: {} } as IncomingMessage;
  const handled = await handleSettingsRoutes("GET", new URL(`http://x${path}`), req, res, ctx as ServerContext, "operator");
  return { handled, status, body };
}

describe("export routes", () => {
  it("lists the sessions", async () => {
    const session = { id: "s1", title: "One", messageCount: 2, updatedAt: 5 };
    const sessionStore = { list: () => [session] } as unknown as ServerContext["sessionStore"];
    const { handled, status, body } = await get("/api/history", { sessionStore });
    expect(handled).toBe(true);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ sessions: [session] });
  });

  it("exports the newest audit lines first, up to count", async () => {
    mkdirSync(join(dataDir, "audit"));
    writeFileSync(join(dataDir, "audit", "2026-01-01.jsonl"), '{"seq":1}\n{"seq":2}\n');
    writeFileSync(join(dataDir, "audit", "2026-01-02.jsonl"), '{"seq":3}\n');
    const { handled, status, body } = await get("/api/logs/export?count=2", { dataDir });
    expect(handled).toBe(true);
    expect(status).toBe(200);
    expect(body).toBe('{"seq":3}\n{"seq":2}');
  });
});
