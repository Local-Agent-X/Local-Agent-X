// A connector's timeoutMs covers the whole exchange with the upstream, headers
// and body. An upstream that sent its headers and then stalled used to outlive
// it, holding the caller's request open for as long as it liked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A public upstream is dialed by undici's fetch through the pinning dispatcher,
// which refuses this machine. Here that fetch is the real one, sent to the
// local test server instead, so its own abort behaviour is what is tested.
const PUBLIC_UPSTREAM = "https://slow.example";
const local = vi.hoisted(() => ({ origin: "" }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: (url: string, init: import("undici").RequestInit) =>
      actual.fetch(url.replace("https://slow.example", local.origin), { ...init, dispatcher: undefined }),
  };
});

import { handleConnectorProxyRoutes } from "./connector-proxy.js";

// The shortest timeout a manifest may ask for.
const TIMEOUT_MS = 1000;

let dir: string;
let server: Server;
/** Settles when the upstream sees its connection from the proxy close. */
let closed: Promise<unknown>;
const prev = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-connector-timeout-"));
  process.env.LAX_DATA_DIR = dir;
  mkdirSync(join(dir, "connectors"), { recursive: true });
});
afterEach(async () => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

/** An upstream behind a connector named "slow", as a local or a public one. */
async function upstream(leg: "local" | "public", listener: RequestListener, timeoutMs = TIMEOUT_MS): Promise<void> {
  server = createServer(listener);
  closed = new Promise((resolve) => server.once("connection", (s: Socket) => s.once("close", resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  local.origin = `http://127.0.0.1:${port}`;
  writeFileSync(join(dir, "security.json"), JSON.stringify({ localServicePorts: [port] }));
  writeFileSync(join(dir, "connectors", "slow.json"), JSON.stringify({
    upstream: leg === "local" ? local.origin : PUBLIC_UPSTREAM, auth: { type: "none" }, allow: ["GET /*"], timeoutMs,
  }));
}

async function proxy(): Promise<{ status: number; body: string }> {
  const res = { statusCode: 0, body: "", setHeader() {}, writeHead(s: number) { res.statusCode = s; return res; }, end(c?: Buffer | string) { if (c) res.body = String(c); return res; } };
  await handleConnectorProxyRoutes("GET", new URL("http://127.0.0.1/api/connectors/slow/x"), { headers: {} } as never, res as never, {} as never, "operator");
  return { status: res.statusCode, body: res.body };
}

describe.each(["local", "public"] as const)("connector proxy: timeoutMs covers headers and body (%s upstream)", (leg) => {
  it("cuts an upstream that stalls after its headers, with the answer late headers get", async () => {
    await upstream(leg, (_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"partial":'); });
    const stalledBody = await proxy();
    await closed;
    expect(stalledBody.status).toBe(502);
    expect(stalledBody.body).not.toContain("partial");

    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await upstream(leg, () => { /* never answers */ });
    const lateHeaders = await proxy();
    await closed;
    expect(stalledBody).toEqual(lateHeaders);
  });

  it("cuts a stream that never ends, though data keeps coming", async () => {
    await upstream(leg, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const tick = setInterval(() => res.write("data: tick\n\n"), 50);
      res.once("close", () => clearInterval(tick));
    });
    expect((await proxy()).status).toBe(502);
    await closed;
  });

  it("returns a slow body that finishes inside the limit", async () => {
    await upstream(leg, (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      let sent = 0;
      const tick = setInterval(() => {
        res.write(`part${sent++};`);
        if (sent === 5) { clearInterval(tick); res.end(); }
      }, 100);
    }, 30_000);
    expect(await proxy()).toEqual({ status: 200, body: "part0;part1;part2;part3;part4;" });
  });

  it("closes a refused redirect's connection instead of leaving its body open", async () => {
    await upstream(leg, (_req, res) => { res.writeHead(302, { Location: "https://elsewhere.example/" }); res.write("moving"); }, 30_000);
    const r = await proxy();
    expect(r.status).toBe(502);
    expect(r.body).toContain("redirects are disabled");
    await closed;
  });
});
