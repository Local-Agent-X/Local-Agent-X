import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SharedDownloads, downloadModelFile, remoteFileSize } from "./model-download.js";

const URL_ = "https://example.test/model.onnx";
let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-model-download-"));
  path = join(dir, "model.onnx");
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const reply = (make: () => Response) => vi.stubGlobal("fetch", vi.fn(async () => make()));
const sized = (text: string, stated: number) => new Response(text, { headers: { "content-length": String(stated) } });

describe("downloadModelFile", () => {
  it("writes the file under its name only once it is whole, reporting each chunk", async () => {
    let finish!: () => void;
    reply(() => new Response(new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Buffer.from("half"));
        finish = () => { c.enqueue(Buffer.from("rest")); c.close(); };
      },
    }), { headers: { "content-length": "8" } }));
    const seen: number[][] = [];
    const done = downloadModelFile({ url: URL_, path, onBytes: (...p) => seen.push(p) });
    await vi.waitFor(() => expect(seen).toEqual([[4, 8]]));
    expect(existsSync(path)).toBe(false);
    finish();
    await done;
    expect(readFileSync(path, "utf8")).toBe("halfrest");
    expect(seen).toEqual([[4, 8], [8, 8]]);
    expect(readdirSync(dir)).toEqual(["model.onnx"]);
    expect(fetch).toHaveBeenCalledWith(URL_, { redirect: "follow", signal: undefined });
  });

  it.each([
    ["an HTTP error", () => new Response("no", { status: 404 }), {}, `HTTP 404 fetching ${URL_}`],
    ["no body", () => new Response(null), {}, `No body from ${URL_}`],
    ["no body, in the caller's words", () => new Response(null), { noBody: "No body" }, "No body"],
    ["a short body", () => sized("abc", 9), { shortfall: "truncated" }, "truncated — got 3 of 9 bytes"],
  ])("%s fails and leaves nothing behind", async (_name, make, words, message) => {
    reply(make);
    await expect(downloadModelFile({ url: URL_, path, onBytes: () => {}, ...words })).rejects.toThrow(new Error(message));
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a short body passes when the caller doesn't ask for the check", async () => {
    reply(() => sized("abc", 9));
    await downloadModelFile({ url: URL_, path, onBytes: () => {} });
    expect(readFileSync(path, "utf8")).toBe("abc");
  });

  it("a connection lost midway keeps its error, drops the partial and leaves an earlier file alone", async () => {
    writeFileSync(path, "earlier");
    let lose!: () => void;
    reply(() => new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(Buffer.from("half")); lose = () => c.error(new Error("terminated")); },
    })));
    const onBytes = vi.fn();
    const done = downloadModelFile({ url: URL_, path, onBytes });
    const failed = expect(done).rejects.toThrow(new Error("terminated"));
    await vi.waitFor(() => expect(onBytes).toHaveBeenCalledWith(4, 0));
    lose();
    await failed;
    expect(readdirSync(dir)).toEqual(["model.onnx"]);
    expect(readFileSync(path, "utf8")).toBe("earlier");
  });

  it("a disk that can't be written rejects", async () => {
    reply(() => new Response("abc"));
    await expect(downloadModelFile({ url: URL_, path: join(dir, "missing", "m"), onBytes: () => {} })).rejects.toThrow(/ENOENT/);
  });
});

describe("remoteFileSize", () => {
  it("is the stated size, and 0 when unstated or unreachable", async () => {
    reply(() => sized("", 42));
    expect(await remoteFileSize(URL_)).toBe(42);
    reply(() => new Response(null));
    expect(await remoteFileSize(URL_)).toBe(0);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await remoteFileSize(URL_)).toBe(0);
  });
});

describe("SharedDownloads", () => {
  /** A download that ends when told to, or when its signal aborts. */
  function controlled() {
    const runs: { report: (p: number) => void; finish: (v: string) => void; signal: AbortSignal }[] = [];
    const start = (report: (p: number) => void, signal: AbortSignal) => new Promise<string>((finish, reject) => {
      signal.addEventListener("abort", () => setTimeout(() => reject(new Error("download stopped")), 10));
      runs.push({ report, finish, signal });
    });
    return { runs, start, downloads: new SharedDownloads<string, number>() };
  }

  it("later callers join: one start, everyone's progress, one result; then a new one can start", async () => {
    const { runs, start, downloads } = controlled();
    const seen: number[][] = [[], []];
    const first = downloads.join("a", start, (p) => seen[0].push(p));
    runs[0].report(1);
    const second = downloads.join("a", start, (p) => seen[1].push(p));
    void downloads.join("b", start).catch(() => {});
    runs[0].report(2);
    expect(downloads.running("a")?.lastProgress).toBe(2);
    expect(runs).toHaveLength(2); // a, and b on its own
    runs[0].finish("done");
    expect(await Promise.all([first, second])).toEqual(["done", "done"]);
    expect(seen).toEqual([[1, 2], [2]]);
    expect(downloads.running("a")).toBeUndefined();
  });

  it("a caller that aborts leaves the others' download running", async () => {
    const { runs, start, downloads } = controlled();
    const leaving = new AbortController();
    const first = downloads.join("a", start, undefined, leaving.signal);
    const second = downloads.join("a", start);
    leaving.abort(new Error("closed"));
    await expect(first).rejects.toThrow("closed");
    expect(runs[0].signal.aborted).toBe(false);
    runs[0].finish("done");
    expect(await second).toBe("done");
  });

  it("the last caller's abort stops the download, and a new caller waits for it to end before starting", async () => {
    const { runs, start, downloads } = controlled();
    const leaving = new AbortController();
    const only = downloads.join("a", start, undefined, leaving.signal);
    const failed = expect(only).rejects.toThrow("download stopped");
    leaving.abort();
    const next = downloads.join("a", start);
    expect(runs).toHaveLength(1);
    await failed;
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    runs[1].finish("done");
    expect(await next).toBe("done");
  });
});
