// Two sessions starting at once ask for the same voice model: there is one
// download, both get its progress, and both are handed a finished file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureModelDownloaded, type FetchProgress } from "./stt-model-fetch.js";
import { ensureTTSModelDownloaded, type TTSFetchProgress } from "./tts-model-fetch.js";
import { ensureVadModelDownloaded, vadModelExists, type VadFetchProgress } from "./vad-model-fetch.js";

const VAD_BYTES = 630_000;
let dataDir: string;
const savedDataDir = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-model-join-"));
  process.env.LAX_DATA_DIR = dataDir;
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (savedDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = savedDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

/** Answers every request with `size(url)` bytes: the first 80% at once, the
 *  rest when `finish` resolves. Returns the GETs made. */
function stubDownloads(size: (url: string) => number, finish: Promise<void>): string[] {
  const gets: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { method?: string }) => {
    const bytes = size(url);
    const headers = { "content-length": String(bytes) };
    if (init?.method === "HEAD") return new Response(null, { headers });
    gets.push(url);
    const early = Math.floor(bytes * 0.8);
    return new Response(new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(new Uint8Array(early));
        await finish;
        c.enqueue(new Uint8Array(bytes - early));
        c.close();
      },
    }), { headers });
  }));
  return gets;
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  return { opened: new Promise<void>((r) => { open = r; }), open };
}

describe("a second caller during a model download", () => {
  it("streaming speech-to-text: one request per file, both callers get complete files", async () => {
    const { opened, open } = gate();
    const size = (url: string) => /encoder/.test(url) ? 1_200_000 : /decoder/.test(url) ? 120_000 : 12_000;
    const gets = stubDownloads(size, opened);
    const seen: FetchProgress[][] = [[], []];
    const both = [0, 1].map((i) => ensureModelDownloaded((p) => seen[i].push(p)));
    await vi.waitFor(() => { for (const s of seen) expect(s.length).toBeGreaterThan(0); });
    open();
    const [a, b] = await Promise.all(both);
    expect(b).toEqual(a);
    expect(gets).toHaveLength(4);
    expect(new Set(gets).size).toBe(4);
    for (const path of [a.encoder, a.decoder, a.joiner, a.tokens]) expect(statSync(path).size).toBe(size(path));
    for (const s of seen) expect(s.at(-1)).toMatchObject({ file: "tokens.txt", fileIndex: 3, fileCount: 4, bytesDownloaded: 12_000, bytesTotal: 12_000, overallPct: 100 });
  });

  it("voice activity: a half-written file past the size check is not handed over", async () => {
    const { opened, open } = gate();
    const gets = stubDownloads(() => VAD_BYTES, opened);
    const seen: VadFetchProgress[][] = [[], []];
    const first = ensureVadModelDownloaded((p) => seen[0].push(p));
    await vi.waitFor(() => expect(seen[0][0]?.bytesDownloaded).toBe(VAD_BYTES * 0.8));
    expect(vadModelExists()).toBe(false);
    const second = ensureVadModelDownloaded((p) => seen[1].push(p)).then((p) => statSync(p.model).size);
    open();
    expect(await second).toBe(VAD_BYTES);
    expect(statSync((await first).model).size).toBe(VAD_BYTES);
    expect(gets).toHaveLength(1);
    for (const s of seen) expect(s.at(-1)).toEqual({ bytesDownloaded: VAD_BYTES, bytesTotal: VAD_BYTES, overallPct: 100 });
  });

  it("text-to-speech: the second caller's progress is reported too", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === "HEAD") return new Response(null);
      if (++calls > 1) throw new Error("offline");
      return new Response(new Uint8Array(1000), { headers: { "content-length": "1000" } });
    }));
    const seen: TTSFetchProgress[][] = [[], []];
    const both = [0, 1].map((i) => ensureTTSModelDownloaded((p) => seen[i].push(p)));
    for (const r of await Promise.allSettled(both)) {
      expect(r).toMatchObject({ status: "rejected", reason: { message: "TTS bundle download failed: offline" } });
    }
    expect(calls).toBe(3); // the bundle's three attempts, once
    expect(seen[0]).toHaveLength(1);
    expect(seen[1]).toEqual(seen[0]);
  });
});
