import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetContextSizingForTests, appliedContext, contextSizingRecord, ensureContextDecision } from "./context-sizing.js";
import { observeChatResidency } from "./context-sizing-adapt.js";
import { estimateResidentBytes } from "./context-sizing-core.js";
import { CONTENTION_COOLDOWN_MS } from "./context-sizing-others.js";
import { ContextSizingStore } from "./context-sizing-store.js";
import { CHECK_EVERY_MS, _resetTenantChecksForTests, fitAroundOtherPrograms, settledContext, type TenantDeps } from "./context-sizing-tenants.js";
import { EMBEDDER_VRAM, fakeFetchJson, MUSE_GLIMMER_30B_INFO, referenceRuntime, RTX_5090, WEIGHTS_MUSE_30B } from "./context-sizing.test-helper.js";

const ROOT = "http://127.0.0.1:11434";
const MODEL = "qwen3.6:27b";
const GIB = 1024 ** 3;
let dir: string;
let now: number;
let sized: number;

const embedder = { name: "mxbai-embed-large:latest", size: EMBEDDER_VRAM, size_vram: EMBEDDER_VRAM };

/** The driver's reading with `others` bytes held by programs outside Ollama
 *  and the given models loaded (the chat model at its estimated footprint). */
async function check(others: number, rows: Array<{ name: string; size: number; size_vram: number; context_length?: number }>): Promise<void> {
  const record = contextSizingRecord(ROOT, MODEL)!;
  const ollama = rows.reduce((sum, r) => sum + (r.name === MODEL
    ? estimateResidentBytes(record.weightsBytes!, record.kvBytesPerToken!, r.context_length ?? 0, record.kvFixedBytes ?? 0)
    : r.size_vram), 0);
  await fitAroundOtherPrograms(ROOT, MODEL, { ps: async () => ({ models: rows }), gpuUsed: async () => ollama + others, ollamaVram: async () => ollama, now: () => now });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-tenants-"));
  process.env.LAX_DATA_DIR = dir;
  now = 5_000_000;
  _resetContextSizingForTests();
  _resetTenantChecksForTests();
  await ensureContextDecision(ROOT, MODEL, {
    deps: {
      fetchJson: fakeFetchJson(referenceRuntime()),
      gpu: async () => RTX_5090,
      store: new ContextSizingStore(join(dir, "local-context-sizing.json")),
      backgroundModels: async () => ["mxbai-embed-large"],
      kvCacheType: () => null,
      now: () => now,
    },
  });
  sized = appliedContext(ROOT, MODEL)!;
});

afterEach(() => {
  delete process.env.LAX_DATA_DIR;
  _resetContextSizingForTests();
  _resetTenantChecksForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("fitAroundOtherPrograms", () => {
  it("leaves the decided size alone when the desktop and a browser fit in the margin", async () => {
    await check(1.5 * GIB, [embedder]);
    expect(appliedContext(ROOT, MODEL)).toBe(sized);
  });

  it("runs smaller while a voice engine holds more than the margin, before the model loads (live 2026-11-18)", async () => {
    // VoxCPM 5.6 GB, the Lite sidecar and the desktop: about 8 GB outside Ollama.
    await check(8 * GIB, [embedder]);
    const reduced = appliedContext(ROOT, MODEL)!;
    expect(reduced).toBeLessThan(sized);
    expect(contextSizingRecord(ROOT, MODEL)?.numCtx).toBe(sized); // the decision itself is untouched
    // What it chose fits beside them: weights + KV + the others + slack on the card.
    const record = contextSizingRecord(ROOT, MODEL)!;
    expect(estimateResidentBytes(record.weightsBytes!, record.kvBytesPerToken!, reduced, record.kvFixedBytes ?? 0) + EMBEDDER_VRAM + 8 * GIB + GIB)
      .toBeLessThanOrEqual(RTX_5090.totalBytes);
  });

  it("measures the others with the chat model loaded, from the estimate and not Ollama's low figure for it", async () => {
    // /api/ps reports the 27B at 18 GB while it holds its whole estimate.
    await check(1.5 * GIB, [{ name: MODEL, size: 18e9, size_vram: 18e9, context_length: sized }, embedder]);
    expect(appliedContext(ROOT, MODEL)).toBe(sized);
  });

  it("reads the card at most once per interval", async () => {
    await check(1.5 * GIB, [embedder]);
    now += CHECK_EVERY_MS - 1;
    await check(8 * GIB, [embedder]);
    expect(appliedContext(ROOT, MODEL)).toBe(sized);
    now += 1;
    await check(8 * GIB, [embedder]);
    expect(appliedContext(ROOT, MODEL)).toBeLessThan(sized);
  });

  it("does nothing without a driver reading", async () => {
    await fitAroundOtherPrograms(ROOT, MODEL, { ps: async () => ({ models: [embedder] }), gpuUsed: async () => null, now: () => now });
    expect(appliedContext(ROOT, MODEL)).toBe(sized);
  });

  it("goes back to the decided size once the voice engine is gone, after the cooldown", async () => {
    await check(8 * GIB, [embedder]);
    const reduced = appliedContext(ROOT, MODEL)!;
    const record = contextSizingRecord(ROOT, MODEL)!;
    const atReduced = estimateResidentBytes(record.weightsBytes!, record.kvBytesPerToken!, reduced, record.kvFixedBytes ?? 0);
    const reply = (others: number) => observeChatResidency(ROOT, MODEL, {
      ps: async () => ({ models: [{ name: MODEL, size: atReduced, size_vram: atReduced, context_length: reduced }, embedder] }),
      gpuUsed: async () => atReduced + EMBEDDER_VRAM + others,
      ollamaVram: async () => atReduced + EMBEDDER_VRAM,
      runnerShared: async () => null,
      now: () => now,
      store: new ContextSizingStore(join(dir, "local-context-sizing.json")),
    });
    const loaded = [{ name: MODEL, size: atReduced, size_vram: atReduced, context_length: reduced }, embedder];
    await reply(8 * GIB);
    now += CONTENTION_COOLDOWN_MS;
    await check(8 * GIB, loaded);
    expect(appliedContext(ROOT, MODEL)).toBe(reduced); // still there: stays small
    await reply(1 * GIB);
    now += CONTENTION_COOLDOWN_MS;
    await check(1 * GIB, loaded);
    expect(appliedContext(ROOT, MODEL)).toBe(sized);
  });
});

describe("a model that is still loading is not another program (live 2026-12-28)", () => {
  const MUSE = "muse-glimmer-1.5:30b";
  const DESKTOP = 3.3 * GIB;
  let museSized: number;
  let used: number;
  let ollama: number | null;
  let rows: unknown[];
  let measured: number;

  const tenants = (): Partial<TenantDeps> => ({
    ps: async () => ({ models: rows }),
    gpuUsed: async () => used,
    ollamaVram: async () => { measured++; return ollama; },
    now: () => now,
  });

  beforeEach(async () => {
    measured = 0;
    const runtime = referenceRuntime();
    runtime.models.push({ name: MUSE, size: WEIGHTS_MUSE_30B, digest: "sha256:muse", info: MUSE_GLIMMER_30B_INFO });
    await ensureContextDecision(ROOT, MUSE, {
      deps: {
        fetchJson: fakeFetchJson(runtime), gpu: async () => RTX_5090,
        store: new ContextSizingStore(join(dir, "local-context-sizing.json")),
        backgroundModels: async () => ["mxbai-embed-large"], kvCacheType: () => null, now: () => now,
      },
    });
    museSized = appliedContext(ROOT, MUSE)!;
    // The reading that cut the window to 32,768: /api/ps empty, 18.8 GB on the
    // card, all but the desktop's share of it Ollama's own runner.
    rows = [];
    used = 18.8e9;
    ollama = used - 1.5 * GIB;
  });

  it("keeps its window while /api/ps does not list it yet", async () => {
    await fitAroundOtherPrograms(ROOT, MUSE, tenants());
    expect(measured).toBe(1);
    expect(appliedContext(ROOT, MUSE)).toBe(museSized);
  });

  it("is left alone when Ollama's processes cannot be measured", async () => {
    ollama = null;
    await fitAroundOtherPrograms(ROOT, MUSE, tenants());
    expect(appliedContext(ROOT, MUSE)).toBe(museSized);
  });

  it("still makes room for what the others really hold, and never for its own weights", async () => {
    used = 18.8e9;
    ollama = used - DESKTOP;
    await fitAroundOtherPrograms(ROOT, MUSE, tenants());
    const fitted = appliedContext(ROOT, MUSE)!;
    expect(fitted).toBeLessThan(museSized);
    expect(fitted).toBeGreaterThan(500_000);
  });

  it("does not charge a model that unloads between the readings to anyone", async () => {
    // Read: 18.8 GB. By the time the processes are measured it is gone.
    let reads = 0;
    await fitAroundOtherPrograms(ROOT, MUSE, { ...tenants(), gpuUsed: async () => (reads++ === 0 ? used : 1.5 * GIB), ollamaVram: async () => 0 });
    expect(appliedContext(ROOT, MUSE)).toBe(museSized);
  });

  it("steps down on the estimate when nothing can be measured but the model is listed, as before", async () => {
    ollama = null;
    rows = [{ name: MUSE, size: 3.3e9, size_vram: 3.3e9, context_length: museSized }];
    used = RTX_5090.totalBytes - 0.2 * GIB;
    await fitAroundOtherPrograms(ROOT, MUSE, tenants());
    expect(appliedContext(ROOT, MUSE)).toBeLessThan(museSized);
  });

  it("measures the processes only once a step-down is due", async () => {
    used = 1.5 * GIB;
    await fitAroundOtherPrograms(ROOT, MUSE, tenants());
    expect(measured).toBe(0);
  });

  it("a load that asks while the check is running waits for its answer", async () => {
    used = 18.8e9;
    let finish!: (bytes: number) => void;
    const slow = { ...tenants(), ollamaVram: () => new Promise<number>((resolve) => { finish = resolve; }) };
    const first = fitAroundOtherPrograms(ROOT, MUSE, slow);
    let secondDone = false;
    const second = fitAroundOtherPrograms(ROOT, MUSE, tenants()).then(() => { secondDone = true; });
    await expect.poll(() => typeof finish).toBe("function");
    expect(secondDone).toBe(false);
    finish(used - DESKTOP);
    await Promise.all([first, second]);
    expect(measured).toBe(0); // the second asked nothing of its own
    expect(appliedContext(ROOT, MUSE)).toBeLessThan(museSized);
  });
});

describe("settledContext", () => {
  it("leaves the context to the runtime when nothing decides one", async () => {
    // An unreachable endpoint: no decision, so no size.
    expect(await settledContext("http://127.0.0.1:9", "nothing:1b", 1_000)).toBeUndefined();
  });
});
