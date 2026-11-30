// canonicalFetch's idle-timeout mode, against real local servers: a streamed
// body (server-sent events) lives past the whole-request timeout while data
// keeps coming, a stalled one is aborted, a server that never answers is
// aborted at the headers deadline, and every redirect rule still holds.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalFetch, EgressRedirectBlocked } from "./web-egress.js";

let dir: string;
const prev = process.env.LAX_DATA_DIR;
let a: Server, b: Server;
let aBase: string, bBase: string;
let authAtB: (string | undefined)[];
const pending: NodeJS.Timeout[] = [];

/** Six events 150 ms apart: 900 ms in all, no gap longer than 150 ms. */
function trickle(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let n = 0;
  const tick = (): void => {
    res.write(`data: ${n}\n\n`);
    if (++n === 6) { res.end(); return; }
    pending.push(setTimeout(tick, 150));
  };
  tick();
}

function route(url: string, res: ServerResponse): void {
  if (url === "/trickle") return trickle(res);
  if (url === "/stall") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: first\n\n"); return; }
  if (url === "/silent") return; // never answers
  if (url === "/odd") { res.writeHead(999); res.end("hi"); return; } // a status a Response cannot be built with
  if (url === "/cross") { res.writeHead(302, { location: `${bBase}/trickle` }); res.end(); return; }
  if (url === "/off-grant") { res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }); res.end(); return; }
  res.writeHead(404); res.end();
}

async function listen(onAuth?: (auth: string | undefined) => void): Promise<Server> {
  const srv = createServer((req, res) => { onAuth?.(req.headers.authorization); route(req.url ?? "", res); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return srv;
}

async function close(srv: Server): Promise<void> {
  srv.closeAllConnections();
  await new Promise<void>((r) => srv.close(() => r()));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-egress-idle-"));
  process.env.LAX_DATA_DIR = dir;
  authAtB = [];
  a = await listen();
  b = await listen((auth) => authAtB.push(auth));
  aBase = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
  bBase = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
  // Both are local services the user registered, so the loopback grant admits them.
  writeFileSync(join(dir, "security.json"), JSON.stringify({ localServicePorts: [aBase, bBase].map((u) => Number(new URL(u).port)) }));
});

afterEach(async () => {
  for (const t of pending.splice(0)) clearTimeout(t);
  await close(a);
  await close(b);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe("canonicalFetch with an idle timeout", () => {
  it("a stream slower than the timeout but steadier than the idle timeout completes", async () => {
    const r = await canonicalFetch(`${aBase}/trickle`, { timeoutMs: 400, idleTimeoutMs: 600 });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/event-stream");
    expect(r.url).toBe(`${aBase}/trickle`);
    expect(await r.text()).toBe([0, 1, 2, 3, 4, 5].map((n) => `data: ${n}\n\n`).join(""));
  });

  it("hands back a reply with a non-standard status as fetched instead of throwing", async () => {
    const r = await canonicalFetch(`${aBase}/odd`, { timeoutMs: 400, idleTimeoutMs: 600 });
    expect(r.status).toBe(999);
    expect(await r.text()).toBe("hi");
  });

  it("the same stream without one dies at the whole-request timeout, as it always has", async () => {
    const r = await canonicalFetch(`${aBase}/trickle`, { timeoutMs: 400 });
    await expect(r.text()).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("a stream that stalls past the idle timeout is aborted with a TimeoutError", async () => {
    const started = Date.now();
    const r = await canonicalFetch(`${aBase}/stall`, { timeoutMs: 5_000, idleTimeoutMs: 300 });
    const reader = r.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: first\n\n");
    await expect(reader.read()).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("a server that sends no headers by the deadline is aborted with a TimeoutError, without waiting out the idle timeout", async () => {
    const started = Date.now();
    await expect(canonicalFetch(`${aBase}/silent`, { timeoutMs: 300, idleTimeoutMs: 10_000 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("the caller's own abort still ends the stream", async () => {
    const caller = new AbortController();
    const r = await canonicalFetch(`${aBase}/stall`, { timeoutMs: 5_000, idleTimeoutMs: 5_000, signal: caller.signal });
    const reader = r.body!.getReader();
    await reader.read();
    caller.abort(new Error("tool deadline"));
    await expect(reader.read()).rejects.toThrow("tool deadline");
  });

  it("a cross-origin redirect drops the credential header, and the streamed body still arrives", async () => {
    const r = await canonicalFetch(`${aBase}/cross`, { headers: { Authorization: "Bearer t" }, timeoutMs: 400, idleTimeoutMs: 600 });
    expect(r.url).toBe(`${bBase}/trickle`);
    expect(await r.text()).toContain("data: 5");
    expect(authAtB).toEqual([undefined]);
  });

  it("a redirect hop is re-checked against the web-access policy before it is dialed", async () => {
    await expect(canonicalFetch(`${aBase}/off-grant`, { timeoutMs: 400, idleTimeoutMs: 600 })).rejects.toBeInstanceOf(EgressRedirectBlocked);
  });
});
