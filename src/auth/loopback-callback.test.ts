import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import {
  startLoopbackCallback,
  type InvalidCallback,
  type LoopbackCallback,
  type LoopbackCallbackOptions,
} from "./loopback-callback.js";

const STATE = "a".repeat(32);
const open: LoopbackCallback<unknown>[] = [];
const blockers: Server[] = [];

afterEach(() => {
  for (const cb of open) cb.close();
  open.length = 0;
  for (const s of blockers) s.close();
  blockers.length = 0;
});

// The pages are the caller's; these record what the listener asked for.
let invalidSeen: InvalidCallback[] = [];
afterEach(() => { invalidSeen = []; });

function start<T = string>(overrides: Partial<LoopbackCallbackOptions<T>> = {}): LoopbackCallback<T> {
  const cb = startLoopbackCallback<T>({
    host: "127.0.0.1", port: 0, path: "/callback", state: STATE,
    portFallback: false, onInvalid: "reject", label: "Test OAuth", successPage: "<p>signed in</p>",
    invalidResponse: (why) => { invalidSeen.push(why); return { status: 400, body: "caller invalid page" }; },
    exchangeFailedResponse: () => ({ status: 500, contentType: "text/plain", body: "caller failure page" }),
    exchange: async (code) => `tokens-for-${code}` as T,
    ...overrides,
  });
  open.push(cb as LoopbackCallback<unknown>);
  return cb;
}

async function hit(cb: LoopbackCallback<unknown>, query: string, path = "/callback"): Promise<{ status: number; body: string; type: string | null }> {
  const port = new URL(await cb.redirectUri).port;
  const res = await fetch(`http://127.0.0.1:${port}${path}?${query}`);
  return { status: res.status, body: await res.text(), type: res.headers.get("content-type") };
}

async function isListening(port: string | number): Promise<boolean> {
  try { await fetch(`http://127.0.0.1:${port}/callback`); return true; } catch { return false; }
}

/** A port nothing is listening on right now. */
async function freePort(): Promise<number> {
  const s = createServer();
  const port = await new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as { port: number }).port)));
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** Send a raw request line, which fetch would normalize away. */
function rawGet(port: number, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let data = "";
    sock.on("data", (d) => { data += String(d); });
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
  });
}

describe("startLoopbackCallback", () => {
  it("resolves with the exchange of a state-checked code and shows the success page", async () => {
    let seenRedirect = "";
    const cb = start({ exchange: async (code, redirectUri) => { seenRedirect = redirectUri; return `tokens-for-${code}`; } });
    const redirectUri = await cb.redirectUri;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const res = await hit(cb, `code=abc&state=${STATE}`);
    expect(res).toEqual({ status: 200, body: "<p>signed in</p>", type: "text/html" });
    await expect(cb.result).resolves.toBe("tokens-for-abc");
    expect(seenRedirect).toBe(redirectUri);
    expect(await isListening(new URL(redirectUri).port)).toBe(false);
  });

  it("checks a state built from the bound port, for a redirect a hosted page forwards", async () => {
    const cb = start({ state: (port) => `${port}.${STATE}` });
    const port = new URL(await cb.redirectUri).port;
    expect((await hit(cb, `code=abc&state=${STATE}`)).status).toBe(400); // the nonce alone is not the state
    const cb2 = start({ state: (p) => `${p}.${STATE}`, onInvalid: "ignore" });
    const port2 = new URL(await cb2.redirectUri).port;
    expect((await hit(cb2, `code=abc&state=${port}.${STATE}`)).status).toBe(400); // another listener's port
    expect((await hit(cb2, `code=abc&state=${port2}.${STATE}`)).status).toBe(200);
    await expect(cb2.result).resolves.toBe("tokens-for-abc");
  });

  it("writes the provider's registered host into the redirect URI", async () => {
    const cb = start({ redirectHost: "localhost" });
    expect(await cb.redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
  });

  it("rejects a state mismatch without exchanging the code, when set to reject", async () => {
    let exchanged = false;
    const cb = start({ exchange: async () => { exchanged = true; return "x"; } });
    const res = await hit(cb, "code=abc&state=wrong");
    expect(res).toEqual({ status: 400, body: "caller invalid page", type: null });
    expect(invalidSeen).toEqual([{ error: null, missingCode: false, stateMismatch: true }]);
    await expect(cb.result).rejects.toThrow(/state mismatch/);
    expect(exchanged).toBe(false);
  });

  it("treats a same-length state of different bytes as a mismatch, not a crash", async () => {
    const cb = start();
    const res = await hit(cb, `code=abc&state=${encodeURIComponent("é".repeat(32))}`);
    expect(res.status).toBe(400);
    await expect(cb.result).rejects.toThrow(/state mismatch/);
  });

  it("ignores a bad callback and still takes the real one, when set to ignore", async () => {
    const cb = start({ onInvalid: "ignore" });
    expect((await hit(cb, "code=abc&state=wrong")).status).toBe(400);
    expect((await hit(cb, `state=${STATE}`)).status).toBe(400);
    expect((await hit(cb, "error=access_denied")).status).toBe(400);
    expect(invalidSeen).toEqual([
      { error: null, missingCode: false, stateMismatch: true },
      { error: null, missingCode: true, stateMismatch: false },
      { error: "access_denied", missingCode: true, stateMismatch: true },
    ]);
    expect((await hit(cb, `code=real&state=${STATE}`)).status).toBe(200);
    await expect(cb.result).resolves.toBe("tokens-for-real");
  });

  it("ends the sign-in on a provider error, when set to reject", async () => {
    const cb = start();
    await hit(cb, "error=access_denied");
    expect(invalidSeen[0].error).toBe("access_denied");
    await expect(cb.result).rejects.toThrow("Test OAuth error: access_denied");
  });

  it("answers 404 on any other path and keeps waiting", async () => {
    const cb = start();
    expect((await hit(cb, `code=abc&state=${STATE}`, "/other")).status).toBe(404);
    expect((await hit(cb, `code=abc&state=${STATE}`)).status).toBe(200);
    await expect(cb.result).resolves.toBe("tokens-for-abc");
  });

  it("answers a failed exchange with the caller's page, never the error text, and rejects with the error", async () => {
    const cb = start({ exchange: async () => { throw new Error("token endpoint said secret-ish things"); } });
    const res = await hit(cb, `code=abc&state=${STATE}`);
    expect(res).toEqual({ status: 500, body: "caller failure page", type: "text/plain" });
    await expect(cb.result).rejects.toThrow("token endpoint said secret-ish things");
  });

  it("answers a second callback 409 while the code is being exchanged, and exchanges once", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const cb = start({ exchange: async (code) => { calls++; await gate; return `tokens-for-${code}`; } });
    const first = hit(cb, `code=abc&state=${STATE}`);
    // The first request is in the exchange once `calls` moves.
    while (calls === 0) await new Promise((r) => setTimeout(r, 5));
    const second = await hit(cb, `code=abc&state=${STATE}`);
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    await expect(cb.result).resolves.toBe("tokens-for-abc");
    expect(calls).toBe(1);
  });

  it("answers an unparseable request 400 and keeps waiting for the real redirect", async () => {
    const cb = start();
    const port = Number(new URL(await cb.redirectUri).port);
    const reply = await rawGet(port, "//");
    expect(reply).toMatch(/^HTTP\/1\.1 400 /);
    expect((await hit(cb, `code=abc&state=${STATE}`)).status).toBe(200);
    await expect(cb.result).resolves.toBe("tokens-for-abc");
  });

  it("times out, rejects, and closes the server", async () => {
    const cb = start({ timeoutMs: 50 });
    const port = new URL(await cb.redirectUri).port;
    await expect(cb.result).rejects.toThrow(/timed out/);
    expect(await isListening(port)).toBe(false);
  });

  it("close() rejects the sign-in and stops listening", async () => {
    const cb = start();
    const port = new URL(await cb.redirectUri).port;
    cb.close();
    await expect(cb.result).rejects.toThrow(/cancelled/);
    expect(await isListening(port)).toBe(false);
  });

  it("close() right after start leaves nothing listening once the bind settles", async () => {
    const port = await freePort();
    const cb = start({ port });
    cb.close();
    await expect(cb.redirectUri).rejects.toThrow(/cancelled/);
    await expect(cb.result).rejects.toThrow(/cancelled/);
    expect(await isListening(port)).toBe(false);
  });

  it("fails both promises when the registered port is taken and no fallback is allowed", async () => {
    const blocker = createServer();
    blockers.push(blocker);
    const taken = await new Promise<number>((r) => blocker.listen(0, "127.0.0.1", () => r((blocker.address() as { port: number }).port)));
    const cb = start({ port: taken });
    await expect(cb.redirectUri).rejects.toThrow(/EADDRINUSE/);
    await expect(cb.result).rejects.toThrow(/EADDRINUSE/);
  });

  it("takes another port when the preferred one is taken and fallback is allowed", async () => {
    const blocker = createServer();
    blockers.push(blocker);
    const taken = await new Promise<number>((r) => blocker.listen(0, "127.0.0.1", () => r((blocker.address() as { port: number }).port)));
    const cb = start({ port: taken, portFallback: true });
    const port = Number(new URL(await cb.redirectUri).port);
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(taken);
  });
});
