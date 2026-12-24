import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleUploadPartRoutes } from "./upload-parts.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "upload-parts-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const config = { maxUploadBytes: 1000 };

async function post(path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  let out = { status: 0, data: {} as Record<string, unknown> };
  const handled = await handleUploadPartRoutes("POST", new URL(`http://x${path}`), req, (status, data) => {
    out = { status, data: data as Record<string, unknown> };
  }, config, dir);
  expect(handled).toBe(true);
  return out;
}

const b64 = (s: string): string => Buffer.from(s).toString("base64");

describe("upload in pieces", () => {
  it("joins the pieces into one stored file, as /api/upload stores it", async () => {
    const { data: { id } } = await post("/api/upload/parts", { name: "clip.mp4", size: 11 });
    expect((await post(`/api/upload/parts/${id}`, { offset: 0, data: b64("hello ") })).data.received).toBe(6);
    expect((await post(`/api/upload/parts/${id}`, { offset: 6, data: b64("world") })).data.received).toBe(11);
    const done = await post(`/api/upload/parts/${id}/done`);
    expect(done.status).toBe(200);
    const file = done.data.file as { url: string; name: string; size: number; isImage: boolean };
    expect(file).toMatchObject({ name: "clip.mp4", size: 11, isImage: false });
    expect(readFileSync(join(dir, file.url.replace("/uploads/", "")), "utf8")).toBe("hello world");
    // The staging copy is gone.
    expect(readdirSync(join(dir, ".parts"))).toEqual([]);
  });

  it("accepts a piece sent twice without writing it again, and refuses a gap", async () => {
    const { data: { id } } = await post("/api/upload/parts", { name: "a.mp4", size: 6 });
    await post(`/api/upload/parts/${id}`, { offset: 0, data: b64("abc") });
    expect((await post(`/api/upload/parts/${id}`, { offset: 0, data: b64("abc") })).data.received).toBe(3);
    const gap = await post(`/api/upload/parts/${id}`, { offset: 4, data: b64("ef") });
    expect(gap.status).toBe(409);
    expect(gap.data.received).toBe(3);
    await post(`/api/upload/parts/${id}`, { offset: 3, data: b64("def") });
    const done = await post(`/api/upload/parts/${id}/done`);
    expect(readFileSync(join(dir, (done.data.file as { url: string }).url.replace("/uploads/", "")), "utf8")).toBe("abcdef");
  });

  it("refuses a file over the size limit, a blocked type, and finishing early", async () => {
    expect((await post("/api/upload/parts", { name: "big.mp4", size: 1001 })).status).toBe(413);
    expect((await post("/api/upload/parts", { name: "run.exe", size: 10 })).status).toBe(400);
    const { data: { id } } = await post("/api/upload/parts", { name: "a.mp4", size: 6 });
    await post(`/api/upload/parts/${id}`, { offset: 0, data: b64("abc") });
    expect((await post(`/api/upload/parts/${id}/done`)).status).toBe(409);
  });

  it("checks the finished file's type signature like a whole-file upload", async () => {
    const { data: { id } } = await post("/api/upload/parts", { name: "fake.png", size: 3 });
    await post(`/api/upload/parts/${id}`, { offset: 0, data: b64("abc") });
    const done = await post(`/api/upload/parts/${id}/done`);
    expect(done.status).toBe(400);
    expect(String(done.data.error)).toMatch(/doesn't match type \.png/);
  });

  it("says an unknown upload is gone", async () => {
    const r = await post(`/api/upload/parts/${"0".repeat(24)}`, { offset: 0, data: b64("a") });
    expect(r.status).toBe(404);
  });
});

describe("an upload over time", () => {
  const MINUTE = 60_000;
  // IDLE_MS in upload-parts.ts, which does not export it.
  const IDLE_LIMIT = 15 * MINUTE;

  // Only the clock is held; the request streams keep their real timers.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") }); });
  afterEach(() => { vi.useRealTimers(); });

  const pass = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };
  const partials = (): string[] => readdirSync(join(dir, ".parts"));
  const begin = async (name: string, size: number): Promise<string> => {
    const r = await post("/api/upload/parts", { name, size });
    expect(r.status).toBe(200);
    return r.data.id as string;
  };
  const piece = (id: string, offset: number, text: string) => post(`/api/upload/parts/${id}`, { offset, data: b64(text) });
  const finishedText = async (id: string): Promise<string> => {
    const done = await post(`/api/upload/parts/${id}/done`);
    expect(done).toMatchObject({ status: 200 });
    return readFileSync(join(dir, (done.data.file as { url: string }).url.replace("/uploads/", "")), "utf8");
  };
  const expectGone = (r: { status: number; data: Record<string, unknown> }): void => {
    expect(r.status).toBe(404);
    expect(String(r.data.error)).toMatch(/upload is gone/);
  };

  it("keeps a slow upload whose pieces keep arriving, however long it takes in all", async () => {
    const id = await begin("slow.mp4", 12);
    const pieces = ["one", "two", "thr", "fou"];
    for (const [i, text] of pieces.entries()) {
      pass(10 * MINUTE);
      expect(await piece(id, i * 3, text)).toEqual({ status: 200, data: { received: (i + 1) * 3 } });
    }
    expect(await finishedText(id)).toBe("onetwothrfou");
    expect(partials()).toEqual([]);
  });

  it("drops an abandoned upload with its bytes at the next request, and tells its client it is gone", async () => {
    const id = await begin("left.mp4", 6);
    expect((await piece(id, 0, "abc")).status).toBe(200);
    expect(partials()).toEqual([id]);
    pass(IDLE_LIMIT + MINUTE);
    // Any request to these routes runs the sweep; this one is for some other upload.
    await piece("0".repeat(24), 0, "x");
    expect(partials()).toEqual([]);
    expectGone(await piece(id, 3, "def"));
    expect(partials()).toEqual([]);
  });

  it("keeps an upload idle for just under the limit", async () => {
    const id = await begin("edge.mp4", 6);
    await piece(id, 0, "abc");
    pass(IDLE_LIMIT - 1);
    expect(await piece(id, 3, "def")).toEqual({ status: 200, data: { received: 6 } });
    expect(await finishedText(id)).toBe("abcdef");
  });

  it.each([["exactly", 0], ["just over", 1]])("drops an upload idle for %s the limit", async (_label, over) => {
    const id = await begin("edge.mp4", 6);
    await piece(id, 0, "abc");
    pass(IDLE_LIMIT + over);
    expectGone(await piece(id, 3, "def"));
    expect(partials()).toEqual([]);
  });

  it("drops only the abandoned one of two uploads", async () => {
    const active = await begin("active.mp4", 9);
    const abandoned = await begin("abandoned.mp4", 9);
    await piece(active, 0, "abc");
    await piece(abandoned, 0, "xyz");
    pass(10 * MINUTE);
    expect((await piece(active, 3, "def")).status).toBe(200);
    expect(partials().sort()).toEqual([active, abandoned].sort());
    pass(10 * MINUTE);
    expect(await piece(active, 6, "ghi")).toEqual({ status: 200, data: { received: 9 } });
    expect(partials()).toEqual([active]);
    expectGone(await piece(abandoned, 3, "uvw"));
    expect(await finishedText(active)).toBe("abcdefghi");
  });
});
