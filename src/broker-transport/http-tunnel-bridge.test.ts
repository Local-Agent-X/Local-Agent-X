// HttpTunnelBridge tests — the phone's REST-over-data-channel proxy, with a fake
// ControlTransport (the `http` data channel) and a fake fetch (the loopback server).
// Asserts: device-allowed requests proxy to loopback with the operator token; disallowed
// paths are refused (403) WITHOUT a fetch; the framed response carries status + body.

import { describe, it, expect, vi } from "vitest";
import { deriveFilesLinkCapability } from "../server/agent-file-links.js";
import { HttpTunnelBridge } from "./http-tunnel-bridge.js";
import type { ControlTransport } from "../screen-stream/peer.js";
import { MAX_CHUNK_CHARS, splitFramed } from "./vendor/protocol.js";

class FakeTransport implements ControlTransport {
  sent: string[] = [];
  private msg: ((t: string) => void) | null = null;
  send(text: string): void {
    this.sent.push(text);
  }
  onMessage(h: (t: string) => void): void {
    this.msg = h;
  }
  onClose(_h: () => void): void {
    /* unused */
  }
  emit(obj: unknown): void {
    this.msg?.(JSON.stringify(obj));
  }
  /** The last framed response the bridge sent. */
  lastRes(): { t: string; id: string; status: number; body: string } {
    return JSON.parse(this.sent[this.sent.length - 1]!);
  }
}

function fakeResponse(status: number, body: string): Response {
  return {
    status,
    text: async () => body,
    headers: { get: () => "application/json" },
  } as unknown as Response;
}

function fakeBinaryResponse(status: number, bytes: Uint8Array, contentType: string): Response {
  return {
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => {
      throw new Error("binary body must not be read as text");
    },
    headers: { get: () => contentType },
  } as unknown as Response;
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("HttpTunnelBridge", () => {
  it("proxies a device-allowed request to the loopback server with the operator token", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, '[{"id":"a","name":"App A"}]'));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "1", method: "GET", path: "/api/apps" });
    await flush();

    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:7007/api/apps",
      expect.objectContaining({ method: "GET", headers: expect.objectContaining({ Authorization: "Bearer op-tok" }) }),
    );
    expect(t.lastRes()).toMatchObject({ t: "res", id: "1", status: 200, body: '[{"id":"a","name":"App A"}]' });
  });

  it("refuses a path outside the device allowlist with 403 and never fetches", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "secret"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "2", method: "GET", path: "/api/files/etc/passwd" });
    await flush();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.lastRes()).toMatchObject({ id: "2", status: 403 });
  });

  it("refuses an allowed path that climbs out to another route, and never fetches", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "{}"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);
    for (const path of ["/api/apps/../settings", "/api/apps/%2e%2e/settings", "@example.com/api/apps"]) {
      t.emit({ t: "req", id: path, method: "GET", path });
      await flush();
      expect(t.lastRes()).toMatchObject({ id: path, status: 403 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("ignores non-request frames", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "x"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "res", id: "x", status: 200, body: "noise" }); // a response, not a request
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(0);
  });

  it("base64-frames a binary asset and never reads it as text", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    const fetchImpl = vi.fn(async () => fakeBinaryResponse(200, png, "image/png"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "9", method: "GET", path: "/apps/foo/logo.png" });
    await flush();

    const res = t.lastRes() as { id: string; status: number; enc?: string; body: string };
    expect(res).toMatchObject({ id: "9", status: 200, enc: "base64" });
    expect(Buffer.from(res.body, "base64").equals(Buffer.from(png))).toBe(true);
  });

  it("frames Office documents as base64 binary — openxmlformats is NOT an xml text type", async () => {
    // Regression: includes("xml") matched application/vnd.openXMLformats and
    // decoded docx/xlsx binaries as lossy UTF-8 text — corrupt on arrival.
    const zipMagic = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x81]);
    const fetchImpl = vi.fn(async () =>
      fakeBinaryResponse(200, zipMagic, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "12", method: "GET", path: "/uploads/abcd1234-budget.xlsx" });
    await flush();

    const res = t.lastRes() as { id: string; status: number; enc?: string; body: string };
    expect(res).toMatchObject({ id: "12", status: 200, enc: "base64" });
    expect(Buffer.from(res.body, "base64").equals(Buffer.from(zipMagic))).toBe(true);
  });

  it("returns 413 for an oversize binary body instead of silently truncating it", async () => {
    // A truncated xlsx is a corrupt xlsx delivered with a 200 — the phone must
    // get a clean error it can surface ("file too large") instead.
    const big = new Uint8Array(8 * 1024 * 1024 + 1);
    const fetchImpl = vi.fn(async () =>
      fakeBinaryResponse(200, big, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "13", method: "GET", path: "/uploads/huge.xlsx" });
    await flush();

    const res = t.lastRes() as { id: string; status: number; enc?: string; body: string };
    expect(res.status).toBe(413);
    expect(res.enc).toBeUndefined();
    expect(res.body).toContain("too large");
  });

  it("returns 413 for an oversize text body instead of slicing it", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "x".repeat(8 * 1024 * 1024 + 1)));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "14", method: "GET", path: "/api/sessions/big" });
    await flush();

    expect(t.lastRes().status).toBe(413);
  });

  it("frames a text response as utf8 with no enc (backward-compatible wire shape)", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, '{"ok":true}'));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "8", method: "GET", path: "/api/apps/foo/state" });
    await flush();

    const res = t.lastRes() as { id: string; body: string; enc?: string };
    expect(res).toMatchObject({ id: "8", body: '{"ok":true}' });
    expect(res.enc).toBeUndefined();
  });

  it("returns 502 when the loopback fetch throws (no silent hang)", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "3", method: "GET", path: "/api/sessions" });
    await flush();
    expect(t.lastRes()).toMatchObject({ id: "3", status: 502 });
  });
});

// A workspace file answers to the files-link capability (ft), which the phone
// never holds; the bridge adds it, and the server hands the request on to the
// agent origin (2026-10-24).
describe("HttpTunnelBridge — workspace files", () => {
  it("adds the files-link capability to a /files request", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "ok"));
    const bridge = new HttpTunnelBridge({ loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }), fetchImpl: fetchImpl as unknown as typeof fetch });
    const t = new FakeTransport();
    bridge.attach(t);
    t.emit({ t: "req", id: "f1", method: "GET", path: "/files/resume-agency/resume.pdf" });
    await flush();
    const url = new URL(String((fetchImpl.mock.calls[0] as unknown[])[0]));
    expect(url.pathname).toBe("/files/resume-agency/resume.pdf");
    expect(url.searchParams.get("ft")).toBe(deriveFilesLinkCapability("op-tok"));
  });

  it("refuses a credential file in the workspace and never fetches", async () => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "SECRET=1"));
    const bridge = new HttpTunnelBridge({ loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }), fetchImpl: fetchImpl as unknown as typeof fetch });
    const t = new FakeTransport();
    bridge.attach(t);
    t.emit({ t: "req", id: "f2", method: "GET", path: "/files/apps/shop/.env" });
    await flush();
    expect(t.lastRes()).toMatchObject({ id: "f2", status: 403 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("HttpTunnelBridge carries a page's safety headers to the phone", () => {
  // The phone's WebView only enforces an agent-built app's CSP if the tunnel
  // delivers it; with content-type alone the app could connect anywhere.
  it("forwards CSP, Permissions-Policy, Referrer-Policy and nosniff, and nothing else", async () => {
    const upstream = new Headers({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'self'; connect-src 'self'",
      "permissions-policy": "camera=()",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "last-modified": "Tue, 29 Dec 2026 10:00:00 GMT",
      "set-cookie": "sid=desktop-session",
      "x-powered-by": "lax",
    });
    const fetchImpl = vi.fn(async () => ({ status: 200, text: async () => "<html></html>", headers: upstream }) as unknown as Response);
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "h1", method: "GET", path: "/apps/demo/" });
    await flush();

    const res = JSON.parse(t.sent[t.sent.length - 1]!) as { headers: Record<string, string> };
    expect(res.headers).toEqual({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'self'; connect-src 'self'",
      "permissions-policy": "camera=()",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
  });
});

describe("HttpTunnelBridge and what a phone may keep", () => {
  const headersFor = async (path: string, status: number) => {
    const upstream = new Headers({ "content-type": "image/png", etag: '"abc"', "cache-control": "private, max-age=31536000, immutable", vary: "Cookie" });
    const fetchImpl = vi.fn(async () => ({ status, arrayBuffer: async () => new ArrayBuffer(2), headers: upstream }) as unknown as Response);
    const bridge = new HttpTunnelBridge({ loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }), fetchImpl: fetchImpl as unknown as typeof fetch });
    const t = new FakeTransport();
    bridge.attach(t);
    t.emit({ t: "req", id: "c1", method: "GET", path });
    await flush();
    expect(fetchImpl).toHaveBeenCalledOnce();
    return (JSON.parse(t.sent.at(-1)!) as { headers: Record<string, string> }).headers;
  };

  for (const status of [200, 304]) {
    it(`carries the caching headers of an app's files on a ${status}`, async () => {
      expect(await headersFor("/apps/demo/logo.png", status)).toEqual({ "content-type": "image/png", etag: '"abc"', "cache-control": "private, max-age=31536000, immutable", vary: "Cookie" });
    });
    for (const path of ["/uploads/abcd1234-photo.png", "/api/personal-agents/dot/avatar", "/apps/../uploads/abcd1234-photo.png"]) {
      it(`carries none for ${path} on a ${status}`, async () => {
        expect(await headersFor(path, status)).toEqual({ "content-type": "image/png" });
      });
    }
  }
});

// A video plays on the phone in pieces (server/byte-range.ts, 2026-11-26): the
// player's Range goes to the desktop, and the piece comes back as a 206 that
// says where it sits in the file.
describe("HttpTunnelBridge carries a piece of a file", () => {
  it("forwards the player's Range and returns the 206 with its Content-Range", async () => {
    const piece = new Uint8Array([1, 2, 3, 4]);
    const upstream = new Headers({ "content-type": "video/mp4", "content-range": "bytes 0-3/9000000", "accept-ranges": "bytes" });
    const fetchImpl = vi.fn(async () => ({
      status: 206,
      arrayBuffer: async () => piece.buffer.slice(0),
      text: async () => { throw new Error("binary body must not be read as text"); },
      headers: upstream,
    }) as unknown as Response);
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);

    t.emit({ t: "req", id: "v1", method: "GET", path: "/videos/clip.mp4", headers: { range: "bytes=0-" } });
    await flush();

    expect(fetchImpl).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ range: "bytes=0-" }) }));
    const res = JSON.parse(t.sent[t.sent.length - 1]!) as { status: number; enc: string; headers: Record<string, string> };
    expect(res).toMatchObject({ status: 206, enc: "base64" });
    expect(res.headers).toEqual({ "content-type": "video/mp4", "content-range": "bytes 0-3/9000000", "accept-ranges": "bytes" });
  });
});

// Personal agents from the phone (owner's call, 2026-11-30): everything but
// making and deleting one. The method is checked as well as the path.
describe("HttpTunnelBridge — personal agents", () => {
  const send = async (method: string, path: string): Promise<{ status: number; fetched: boolean }> => {
    const fetchImpl = vi.fn(async () => fakeResponse(200, "{}"));
    const bridge = new HttpTunnelBridge({
      loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const t = new FakeTransport();
    bridge.attach(t);
    t.emit({ t: "req", id: "p", method, path, ...(method === "GET" ? {} : { body: "{}" }) });
    await flush();
    return { status: t.lastRes().status, fetched: fetchImpl.mock.calls.length > 0 };
  };

  it("reaches the list, an agent, its change, activity, approvals, triggers, a run now, its notes and browser, and a draft's read and edit", async () => {
    for (const [method, path] of [
      ["GET", "/api/personal-agents"],
      ["GET", "/api/personal-agents/tpl-1-abc"],
      ["PATCH", "/api/personal-agents/tpl-1-abc"],
      ["GET", "/api/personal-agents/connectors"],
      ["GET", "/api/personal-agents/capabilities"],
      ["GET", "/api/personal-agents/tpl-1-abc/activity"],
      ["GET", "/api/personal-agents/tpl-1-abc/activity/run:r1"],
      ["GET", "/api/personal-agents/tpl-1-abc/approvals"],
      ["GET", "/api/personal-agents/tpl-1-abc/triggers"],
      ["POST", "/api/personal-agents/tpl-1-abc/jobs/job-1/run"],
      ["GET", "/api/personal-agents/tpl-1-abc/notes"],
      ["PUT", "/api/personal-agents/tpl-1-abc/notes"],
      ["GET", "/api/personal-agents/tpl-1-abc/browser"],
      ["POST", "/api/personal-agents/tpl-1-abc/browser/sign-out"],
      ["POST", "/api/personal-agents/tpl-1-abc/browser/sign-out-all"],
      ["GET", "/api/personal-agents/tpl-1-abc/avatar?v=188d4191686b"],
      ["PUT", "/api/personal-agents/tpl-1-abc/avatar"],
      ["DELETE", "/api/personal-agents/tpl-1-abc/avatar"],
      ["GET", "/api/inbox/draft?id=in-1"],
      ["POST", "/api/inbox/edit"],
    ] as const) {
      expect(await send(method, path), `${method} ${path}`).toEqual({ status: 200, fetched: true });
    }
  });

  it("refuses making or deleting an agent, and every other agent or inbox write, without a fetch", async () => {
    for (const [method, path] of [
      ["POST", "/api/personal-agents"],
      ["DELETE", "/api/personal-agents/tpl-1-abc"],
      ["POST", "/api/personal-agents/tpl-1-abc"],
      ["PUT", "/api/personal-agents/tpl-1-abc"],
      ["POST", "/api/personal-agents/suggest-capabilities"],
      ["DELETE", "/api/personal-agents/tpl-1-abc/notes"],
      ["POST", "/api/personal-agents/tpl-1-abc/notes"],
      ["PUT", "/api/personal-agents/tpl-1-abc/browser"],
      ["GET", "/api/personal-agents/tpl-1-abc/browser/sign-out"],
      ["POST", "/api/personal-agents/tpl-1-abc/browser/sign-in"],
      ["POST", "/api/personal-agents/tpl-1-abc/avatar"],
      ["DELETE", "/api/personal-agents/tpl-1-abc%2Favatar"],
      ["GET", "/api/personal-agents/tpl-1-abc/jobs/job-1/run"],
      ["POST", "/api/personal-agents/tpl-1-abc%2Fjobs%2Fjob-1%2Frun"],
      ["POST", "/api/inbox/act"],
      ["POST", "/api/inbox/dismiss"],
      ["GET", "/api/inbox"],
      ["POST", "/api/inbox/draft"],
      ["GET", "/api/inbox/edit"],
    ] as const) {
      expect(await send(method, path), `${method} ${path}`).toEqual({ status: 403, fetched: false });
    }
  });
});

// A request too big for one data-channel message (a picture the phone uploads)
// arrives in chunks; the desktop joins it and says on every response that it does.
describe("HttpTunnelBridge joins a request sent in chunks", () => {
  const setup = () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => fakeResponse(200, JSON.stringify({ got: String(init?.body ?? "").length })));
    const bridge = new HttpTunnelBridge({ loopback: () => ({ origin: "http://127.0.0.1:7007", token: "op-tok" }), fetchImpl: fetchImpl as unknown as typeof fetch });
    const t = new FakeTransport();
    bridge.attach(t);
    return { fetchImpl, t };
  };

  it("proxies the joined request once its last chunk lands, in any order", async () => {
    const { fetchImpl, t } = setup();
    const body = JSON.stringify({ image: "x".repeat(MAX_CHUNK_CHARS * 2) });
    const parts = splitFramed("up-1", JSON.stringify({ t: "req", id: "up-1", method: "PUT", path: "/api/personal-agents/tpl-1/avatar", body, chunked: true }));
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts.slice(1)) t.emit(JSON.parse(part));
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    t.emit(JSON.parse(parts[0]!));
    await flush();
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:7007/api/personal-agents/tpl-1/avatar", expect.objectContaining({ method: "PUT", body }));
    expect(t.lastRes()).toMatchObject({ id: "up-1", status: 200, joinsChunks: true });
  });

  it("says it joins chunks on an ordinary response too, and refuses a split request that is not allowed", async () => {
    const { fetchImpl, t } = setup();
    t.emit({ t: "req", id: "a", method: "GET", path: "/api/apps" });
    await flush();
    expect(t.lastRes()).toMatchObject({ id: "a", joinsChunks: true });
    const parts = splitFramed("bad", JSON.stringify({ t: "req", id: "bad", method: "POST", path: "/api/personal-agents", body: "y".repeat(MAX_CHUNK_CHARS * 2) }));
    for (const part of parts) t.emit(JSON.parse(part));
    await flush();
    expect(t.lastRes()).toMatchObject({ id: "bad", status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("drops a split request claiming more chunks than any body may fill", async () => {
    const { fetchImpl, t } = setup();
    t.emit({ t: "chunk", id: "huge", i: 0, n: 100_000, b: "{" });
    await flush();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(t.sent).toHaveLength(0);
  });
});
