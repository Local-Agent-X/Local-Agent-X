// canonicalFetch's pinned origin: another Agent X this machine paired with is
// reached only over a TLS connection showing the certificate it was paired
// with. Its certificate is self-signed, so nothing but the pin accepts it;
// any other certificate closes the connection before a byte of the request is
// written, with words that say to pair again; and plain http to its host is
// refused before any dial. Every server here is a real TLS server on this
// machine (the transport reaches a paired machine on this computer as an
// operator-configured local service), so each handshake is real.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeServeCertificate, type ServeCertificate } from "../mcp-serve/cert.js";
import { canonicalFetch, EgressRedirectBlocked } from "./web-egress.js";
import { forgetPinnedOrigin, PinnedCertificateChanged, pinnedOriginDispatcher, type PinnedLookup } from "./web-egress-pinned-origin.js";

/** A paired machine's serving side: what reached it after each handshake, and how many requests it answered. */
interface Machine { url: string; server: HttpsServer; bytes: number; requests: number }

const open: Array<HttpsServer | HttpServer> = [];
let dir: string;
const prev = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-pinned-origin-"));
  process.env.LAX_DATA_DIR = dir;
});
afterEach(async () => {
  for (const s of open.splice(0)) {
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

async function machine(cert: ServeCertificate, closeEach = false): Promise<Machine> {
  const m = { bytes: 0, requests: 0 } as Machine;
  m.server = createHttpsServer({ key: cert.key, cert: cert.cert, minVersion: "TLSv1.3" }, (_req, res) => {
    m.requests++;
    res.writeHead(200, { "content-type": "text/plain", ...(closeEach ? { connection: "close" } : {}) });
    res.end("paired machine answered");
  });
  m.server.on("secureConnection", (socket: TLSSocket) => socket.on("data", (chunk: Buffer) => { m.bytes += chunk.length; }));
  await new Promise<void>((resolve) => m.server.listen(0, "127.0.0.1", resolve));
  open.push(m.server);
  m.url = `https://127.0.0.1:${(m.server.address() as AddressInfo).port}/mcp`;
  return m;
}

/** A request as the transport sends one to a paired machine on this computer. */
function toPaired(url: string, pin: string, target = url): ReturnType<typeof canonicalFetch> {
  return canonicalFetch(target, { method: "POST", body: "{}", timeoutMs: 5_000, operatorLocalService: url, pinnedOrigin: { url, pin } });
}

const failure = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);
const causeOf = (e: unknown): unknown => (e as { cause?: unknown })?.cause ?? e;

describe("a paired machine is reached by its certificate's pin", () => {
  it("reaches it by the pin alone: its self-signed certificate is refused to a request that names no pin", async () => {
    const cert = makeServeCertificate();
    const m = await machine(cert);
    const r = await toPaired(m.url, cert.pin);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("paired machine answered");
    expect(m.requests).toBe(1);

    const unpinned = await failure(canonicalFetch(m.url, { method: "POST", body: "{}", timeoutMs: 5_000, operatorLocalService: m.url }));
    expect(unpinned).toBeInstanceOf(Error);
    expect(m.requests).toBe(1);
  });

  it("a machine showing another certificate is refused before a byte of the request is sent, in words that say to pair again", async () => {
    const m = await machine(makeServeCertificate());
    const pairedWith = makeServeCertificate().pin;
    const e = causeOf(await failure(toPaired(m.url, pairedWith)));
    expect(e).toBeInstanceOf(PinnedCertificateChanged);
    expect((e as Error).message).toContain("pair the two machines again (re-pair)");
    expect(m.bytes).toBe(0);
    expect(m.requests).toBe(0);
  });

  it("every connection shows its certificate: a machine that changes it between requests is refused on the next one", async () => {
    const first = makeServeCertificate();
    const m = await machine(first, true);
    expect((await toPaired(m.url, first.pin)).status).toBe(200);
    const second = makeServeCertificate();
    m.server.setSecureContext({ key: second.key, cert: second.cert, minVersion: "TLSv1.3" });
    const before = m.bytes;
    expect(causeOf(await failure(toPaired(m.url, first.pin)))).toBeInstanceOf(PinnedCertificateChanged);
    expect(m.bytes).toBe(before);
    expect(m.requests).toBe(1);
  });

  it("plain http to the paired machine's host is refused before any dial, and so is a pinned address that is not https", async () => {
    let reached = 0;
    const plain = createHttpServer((_req, res) => { reached++; res.end("plain"); });
    await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
    open.push(plain);
    const port = (plain.address() as AddressInfo).port;
    const cert = makeServeCertificate();
    const pinned = `https://127.0.0.1:${port}/mcp`;
    const http = `http://127.0.0.1:${port}/mcp`;

    expect(await failure(toPaired(pinned, cert.pin, http))).toBeInstanceOf(EgressRedirectBlocked);
    expect(await failure(toPaired(http, cert.pin))).toBeInstanceOf(EgressRedirectBlocked);
    expect(await failure(canonicalFetch(pinned, { pinnedOrigin: { url: pinned, pin: "" }, operatorLocalService: pinned, timeoutMs: 5_000 }))).toBeInstanceOf(EgressRedirectBlocked);
    expect(reached).toBe(0);
  });
});

describe("the connections kept to a paired machine", () => {
  const lookup = (() => {}) as unknown as PinnedLookup;
  const closed = (d: unknown): boolean => (d as { closed: boolean }).closed;

  it("are kept per machine: a new address for the same pin closes the old address's, and forgetting the machine closes its own", () => {
    const pin = makeServeCertificate().pin;
    const pinned = { url: "https://192.168.1.20:7443/mcp", pin };
    const first = pinnedOriginDispatcher(pinned, "https://192.168.1.20:7443\n", lookup);
    expect(pinnedOriginDispatcher(pinned, "https://192.168.1.20:7443\n", lookup)).toBe(first);
    const moved = pinnedOriginDispatcher({ url: "https://192.168.1.31:7443/mcp", pin }, "https://192.168.1.31:7443\n", lookup);
    expect(moved).not.toBe(first);
    expect(closed(first)).toBe(true);
    expect(closed(moved)).toBe(false);
    forgetPinnedOrigin(pin.toLowerCase());
    expect(closed(moved)).toBe(true);
    const again = pinnedOriginDispatcher({ url: "https://192.168.1.31:7443/mcp", pin }, "https://192.168.1.31:7443\n", lookup);
    expect(again).not.toBe(moved);
    forgetPinnedOrigin(pin);
  });

  it("a request still reaches the machine at its new address after the old one's connections are closed", async () => {
    const cert = makeServeCertificate();
    const a = await machine(cert);
    const b = await machine(cert);
    expect((await toPaired(a.url, cert.pin)).status).toBe(200);
    expect((await toPaired(b.url, cert.pin)).status).toBe(200);
    expect([a.requests, b.requests]).toEqual([1, 1]);
    forgetPinnedOrigin(cert.pin);
  });
});
