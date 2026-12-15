// A refused call to 127.0.0.1 whose server listens on ::1 says so in its
// result (net/loopback-twin.ts): a skeptic's preview bound IPv6 only and its
// report blamed the sandbox (habit-tracker, 2026-12-15). The wire is a
// scripted undici fetch that refuses; the IPv6 listener is real.
import { createServer, type Server } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("undici", async (importActual) => ({
  ...(await importActual<typeof import("undici")>()),
  fetch: async (url: unknown) => {
    throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED", message: `connect ECONNREFUSED ${new URL(String(url)).host}` } });
  },
}));
const { createHttpRequestTool } = await import("./http-request.js");
const { ownedLoopbackPortsCurrent, registerOwnedProcess, unregisterOwnedProcess } = await import("./owned-listeners.js");

describe("http_request: a refused loopback call", () => {
  let server: Server | undefined;
  let port = 0;
  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      const s = createServer();
      s.once("error", () => resolve()); // no IPv6 loopback on this host: nothing to show
      s.listen(0, "::1", () => { server = s; port = (s.address() as { port: number }).port; resolve(); });
    });
    // The listener is this process's own, as a server the agent started is:
    // only then may http_request reach a loopback port at all.
    registerOwnedProcess(process.pid);
    await ownedLoopbackPortsCurrent();
  });
  afterAll(async () => {
    unregisterOwnedProcess(process.pid);
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  });

  it("names the IPv6 address that answers on the same port", async () => {
    if (!server) return;
    const res = await createHttpRequestTool().execute({ url: `http://127.0.0.1:${port}/` });
    expect(res.content).toContain("HTTP request failed");
    expect(res.content).toContain(`[::1]:${port} answers`);
    expect(res.content).toContain(`http://localhost:${port}/`);
  });
});
