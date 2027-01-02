import { describe, it, expect, afterEach, vi } from "vitest";
import { Agent, createServer, get as httpGet, type Server } from "node:http";
import { connect } from "node:net";
import {
  LoopbackCallbackRefused,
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

/** A GET through `agent`, which reuses a connection the listener leaves open, as a browser does. */
function agentGet(agent: Agent, port: number, path: string): Promise<{ status: number; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: "127.0.0.1", port, path, agent }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection }));
    }).on("error", reject);
  });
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
    expect(invalidSeen).toEqual([{ error: null, missingCode: false, stateMismatch: true, replaced: false }]);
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
      { error: null, missingCode: false, stateMismatch: true, replaced: false },
      { error: null, missingCode: true, stateMismatch: false, replaced: false },
      { error: "access_denied", missingCode: true, stateMismatch: true, replaced: false },
    ]);
    expect((await hit(cb, `code=real&state=${STATE}`)).status).toBe(200);
    await expect(cb.result).resolves.toBe("tokens-for-real");
  });

  // The user pressed Deny: the provider's redirect carries this sign-in's state and an error. Nothing else can come for that state.
  it("ends the sign-in on the provider's refusal with the right state, even when set to ignore, and stops listening", async () => {
    let exchanged = false;
    const cb = start({ onInvalid: "ignore", exchange: async () => { exchanged = true; return "x"; } });
    const port = new URL(await cb.redirectUri).port;
    expect((await hit(cb, `error=access_denied&state=wrong`)).status).toBe(400);
    expect(await isListening(port)).toBe(true);
    expect((await hit(cb, `error=access_denied&state=${STATE}`)).status).toBe(400);
    expect(invalidSeen.at(-1)).toEqual({ error: "access_denied", missingCode: true, stateMismatch: false, replaced: false });
    const ended = await cb.result.then(() => null, (e: unknown) => e);
    expect(ended).toBeInstanceOf(LoopbackCallbackRefused);
    expect((ended as LoopbackCallbackRefused).error).toBe("access_denied");
    expect(await isListening(port)).toBe(false);
    expect(exchanged).toBe(false);
  });

  it("logs ignored callbacks at most once a minute, however many come, and keeps waiting", async () => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(level =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }));
    try {
      const cb = start({ onInvalid: "ignore" });
      for (let i = 0; i < 50; i++) expect((await hit(cb, `code=forged&state=wrong-${i}`)).status).toBe(400);
      expect(lines.filter(l => l.includes("ignored a callback"))).toHaveLength(1);
      expect((await hit(cb, `code=real&state=${STATE}`)).status).toBe(200);
      await expect(cb.result).resolves.toBe("tokens-for-real");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("keeps the ignored-callback minute on a monotonic clock: a wall-clock jump neither silences the line nor lets one through early", async () => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(level =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }));
    // Only the clocks are faked; the listener's own timers and sockets run for real.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const ignored = (): number => lines.filter(l => l.includes("ignored a callback")).length;
    try {
      const cb = start({ onInvalid: "ignore" });
      await hit(cb, "code=forged&state=wrong-1");
      expect(ignored()).toBe(1);
      // The wall clock goes back an hour while a minute passes: the next one is still logged.
      vi.setSystemTime(Date.now() - 3_600_000);
      vi.advanceTimersByTime(60_000);
      await hit(cb, "code=forged&state=wrong-2");
      expect(ignored()).toBe(2);
      // It jumps two hours ahead with no time passing: the one after waits out its minute.
      vi.setSystemTime(Date.now() + 7_200_000);
      await hit(cb, "code=forged&state=wrong-3");
      expect(ignored()).toBe(2);
      vi.advanceTimersByTime(60_000);
      await hit(cb, "code=forged&state=wrong-4");
      expect(ignored()).toBe(3);
      expect(lines.filter(l => l.includes("ignored a callback")).at(-1)).toContain("(1 more ignored since the last such line)");
    } finally {
      vi.useRealTimers();
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("ends the sign-in on a provider error, when set to reject", async () => {
    const cb = start();
    await hit(cb, "error=access_denied");
    expect(invalidSeen[0].error).toBe("access_denied");
    await expect(cb.result).rejects.toThrow("Test OAuth error: access_denied");
  });

  // A browser keeps its connection alive; one left open past a sign-in that
  // ended would carry the next sign-in's redirect on the same port to the old
  // listener ("already finished"), and the new one would wait out its time.
  it("closes the browser's connection with each answer, so a sign-in started at once on the same port gets the next redirect", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const port = await freePort();
      const first = start({ port, onInvalid: "ignore" });
      await first.redirectUri;
      const refused = await agentGet(agent, port, `/callback?error=access_denied&state=${STATE}`);
      expect(refused).toMatchObject({ status: 400, connection: "close" });
      await expect(first.result).rejects.toBeInstanceOf(LoopbackCallbackRefused);

      const next = "b".repeat(32);
      const second = start({ port, onInvalid: "ignore", state: next });
      await second.redirectUri;
      expect(await agentGet(agent, port, `/callback?code=again&state=${next}`)).toMatchObject({ status: 200, connection: "close" });
      await expect(second.result).resolves.toBe("tokens-for-again");
    } finally {
      agent.destroy();
    }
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

  it("finishes with the address pasted from a browser on another machine, once, and stops listening", async () => {
    const cb = start({ onInvalid: "ignore" });
    const port = new URL(await cb.redirectUri).port;
    for (const wrong of ["", "just-a-code", "http://localhost:1455/auth/callback?code=c", `http://localhost:1455/auth/callback?code=c&state=${"b".repeat(32)}`]) {
      await expect(cb.paste(wrong), wrong).rejects.toThrow("isn't from this sign-in");
    }
    await cb.paste(` http://localhost:1455/auth/callback?code=c9&state=${STATE}\n`);
    expect(await cb.result).toBe("tokens-for-c9");
    await expect(cb.paste(`http://localhost:1455/x?code=c9&state=${STATE}`)).rejects.toThrow("No sign-in is waiting");
    expect(await isListening(port)).toBe(false);
  });

  it("does not show what the token endpoint said about a pasted address", async () => {
    const cb = start({ exchange: async () => { throw new Error("secret-reply"); } });
    await cb.redirectUri;
    await expect(cb.paste(`http://localhost:1455/x?code=c&state=${STATE}`)).rejects.toThrow("was not accepted");
    await expect(cb.result).rejects.toThrow("secret-reply");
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
