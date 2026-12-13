import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
