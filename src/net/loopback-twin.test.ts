import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loopbackTwinNote } from "./loopback-twin.js";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))); });
const listenOn = (host: string) => new Promise<number>((resolve, reject) => {
  const s = createServer();
  servers.push(s);
  s.once("error", reject);
  s.listen(0, host, () => resolve((s.address() as { port: number }).port));
});

// habit-tracker, 2026-12-15: vite bound ::1, the browser was refused at
// 127.0.0.1 on the same port, and the worker blamed the sandbox.
describe("a refused loopback call whose server is on the other loopback address", () => {
  it("names the address that answers and the URL that reaches it", async () => {
    let port: number;
    try { port = await listenOn("::1"); } catch { return; } // a host with no IPv6 loopback has no such case
    const note = await loopbackTwinNote(`http://127.0.0.1:${port}/`, "net::ERR_CONNECTION_REFUSED");
    expect(note).toContain(`[::1]:${port} answers`);
    expect(note).toContain(`http://localhost:${port}/`);
  });

  it("says nothing when the other address does not answer either", async () => {
    expect(await loopbackTwinNote("http://127.0.0.1:7311/", "connect ECONNREFUSED 127.0.0.1:7311", async () => false)).toBe("");
  });

  it("says nothing for a failure that is not a refusal, or a host that is not a loopback address", async () => {
    const answers = async () => true;
    expect(await loopbackTwinNote("http://127.0.0.1:7311/", "ETIMEDOUT", answers)).toBe("");
    expect(await loopbackTwinNote("http://localhost:7311/", "ECONNREFUSED", answers)).toBe("");
    expect(await loopbackTwinNote("https://example.com/", "ECONNREFUSED", answers)).toBe("");
  });

  it("asks the IPv4 address after a refusal at the IPv6 one", async () => {
    const asked: string[] = [];
    const note = await loopbackTwinNote("http://[::1]:5177/x", "ECONNREFUSED", async (host, port) => { asked.push(`${host}:${port}`); return true; });
    expect(asked).toEqual(["127.0.0.1:5177"]);
    expect(note).toContain("http://localhost:5177/x");
  });
});
