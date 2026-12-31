import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _resetContextSizingForTests, appliedContext, contextSizingRecord, ensureContextDecision, type SizingDeps } from "./context-sizing.js";
import { observeChatResidency } from "./context-sizing-adapt.js";
import { estimateResidentBytes } from "./context-sizing-core.js";
import { CONTENTION_COOLDOWN_MS } from "./context-sizing-others.js";
import { ContextSizingStore, SizingRecordSchema } from "./context-sizing-store.js";
import { _resetTenantChecksForTests, fitAroundOtherPrograms } from "./context-sizing-tenants.js";
import { EMBEDDER_VRAM, fakeFetchJson, MUSE_GLIMMER_30B_INFO, referenceRuntime, RTX_5090, WEIGHTS_MUSE_30B } from "./context-sizing.test-helper.js";

const ROOT = "http://127.0.0.1:11434";
const MUSE = "muse-glimmer-1.5:30b";
const DECIDED = 630_784;
const MIN = 60_000;
/** The runner's own host buffers per Ollama's log: 67.5 MiB + 1 KiB a token,
 *  for the model and again for its draft, plus the embedder's. */
const hostBuffers = (ctx: number) => 2 * (67.53 * 1024 ** 2 + 1_024 * ctx) + 0.08e9;

let dir: string;
let file: string;
let now: number;
let version: string;
/** VRAM the other programs hold. */
let others: number;
/** The size the runtime has loaded; 0 when none. */
let loaded: number;
/** Every size the model was loaded at, in order. */
let loads: number[];
let measurable: boolean;

const embedder = { name: "mxbai-embed-large:latest", size: EMBEDDER_VRAM, size_vram: EMBEDDER_VRAM };
const held = () => {
  const r = contextSizingRecord(ROOT, MUSE)!;
  return loaded ? estimateResidentBytes(r.weightsBytes!, r.kvBytesPerToken!, loaded, r.kvFixedBytes ?? 0) : 0;
};
const readings = () => ({
  ps: async () => ({ models: loaded ? [{ name: MUSE, size: 3e9, size_vram: 3e9, context_length: loaded }, embedder] : [embedder] }),
  gpuUsed: async () => Math.min(RTX_5090.totalBytes, held() + EMBEDDER_VRAM + others),
  ollamaVram: async () => (measurable ? held() + EMBEDDER_VRAM : null),
  now: () => now,
});

function decide(over: Partial<SizingDeps> = {}, parameters?: string) {
  const runtime = referenceRuntime();
  runtime.version = version;
  runtime.models.push({ name: MUSE, size: WEIGHTS_MUSE_30B, digest: "sha256:muse", info: MUSE_GLIMMER_30B_INFO, parameters });
  return ensureContextDecision(ROOT, MUSE, { deps: {
    fetchJson: fakeFetchJson(runtime), gpu: async () => RTX_5090, ram: () => null, store: new ContextSizingStore(file),
    backgroundModels: async () => ["mxbai-embed-large"], kvCacheType: () => null, now: () => now, ...over,
  } });
}

/** One request as the transport makes it: settle the size, load, reply. */
async function turn(reply: { tokPerSec: number; depth?: number; shared?: number; othersMeanwhile?: number } = { tokPerSec: 180, depth: 170_000 }): Promise<number> {
  await fitAroundOtherPrograms(ROOT, MUSE, readings());
  const size = appliedContext(ROOT, MUSE)!;
  if (size !== loaded) loads.push(size);
  loaded = size;
  now += 20_000;
  others = reply.othersMeanwhile ?? others;
  await observeChatResidency(ROOT, MUSE, { ...readings(), runnerShared: async () => reply.shared ?? hostBuffers(loaded) },
    { tokens: 200, durationNs: (200 / reply.tokPerSec) * 1e9, contextTokens: reply.depth ?? 0 });
  return size;
}

/** LAX quits and starts again; the runtime unloads the model. */
function restart(): void {
  _resetContextSizingForTests();
  _resetTenantChecksForTests();
  loaded = 0;
}

/** A size that pages: 2 GB of the runner outside VRAM beyond its buffers. */
const paging = (othersMeanwhile?: number) => turn({ othersMeanwhile, tokPerSec: 20, depth: 170_000, shared: hostBuffers(loaded || DECIDED) + 2e9 });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-others-"));
  file = join(dir, "local-context-sizing.json");
  process.env.LAX_DATA_DIR = dir;
  now = 5_000_000;
  version = "0.40.26";
  others = 1.5e9;
  loaded = 0;
  loads = [];
  measurable = true;
  _resetContextSizingForTests();
  _resetTenantChecksForTests();
  await decide();
});

afterEach(() => {
  delete process.env.LAX_DATA_DIR;
  _resetContextSizingForTests();
  _resetTenantChecksForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("the runner's own host buffers are not paging (live 2026-12-30/31)", () => {
  it("keeps the decided window through a night of replies at 1.6 GB in system memory, each faster than the last", async () => {
    // It was 688,128 tokens on the 32 GB card then; a card with room for them.
    rmSync(file);
    restart();
    await decide({ gpu: async () => ({ ...RTX_5090, totalBytes: 48e9 }) });
    const large = appliedContext(ROOT, MUSE)!;
    expect(large).toBeGreaterThanOrEqual(688_128);
    expect(hostBuffers(large)).toBeGreaterThan(1.5 * 1024 ** 3); // what the flat line read as paging
    for (let i = 0; i < 40; i++) await turn({ tokPerSec: 150 + i * 2, depth: 175_000 });
    expect(loads).toEqual([large]);
    expect(contextSizingRecord(ROOT, MUSE)).toMatchObject({ verification: "verified" });
  });

  it("does not reload for one slow reply while a game takes the GPU: the next ran at full speed", async () => {
    await turn({ tokPerSec: 211, depth: 174_000 });
    await turn({ tokPerSec: 46, depth: 177_831, shared: 2.1e9 });
    await turn({ tokPerSec: 182, depth: 178_000 });
    expect(loads).toEqual([DECIDED]);
  });

  it("still steps down for memory the buffers do not explain", async () => {
    await turn();
    await paging();
    expect(appliedContext(ROOT, MUSE)).toBeLessThan(DECIDED);
  });
});

describe("a size that did not hold comes back on measured memory, never on time", () => {
  it("stays down with 3.2 GB held elsewhere, quiet for 10, 30 and 120 minutes", async () => {
    await turn();
    await paging(3.2e9); // the game starts while the model is loaded
    const settled = await turn();
    expect(settled).toBeLessThan(DECIDED);
    for (const quiet of [10, 30, 120]) {
      now += quiet * MIN;
      expect(await turn()).toBe(settled);
      now += quiet * MIN;
      expect(await turn()).toBe(settled);
    }
    expect(loads).toEqual([DECIDED, settled]);
  });

  it("stays down when it failed beside programs the margin should have covered: the estimate was wrong, and time does not mend it", async () => {
    await turn();
    await paging(); // others at 1.5 GB
    const settled = await turn();
    for (let i = 0; i < 12; i++) { now += 30 * MIN; expect(await turn()).toBe(settled); }
    // Unloaded, so growing would cost nothing: still not chosen.
    loaded = 0;
    now += 120 * MIN;
    expect(await turn()).toBe(settled);
  });

  it("grows once when the others let go of what was missing and it holds, and not while the run is turning", async () => {
    others = 3.2e9;
    await turn();
    loads = [];
    const settled = loaded;
    expect(settled).toBeLessThan(DECIDED);
    others = 1e9;
    for (let i = 0; i < 60; i++) { now += MIN; expect(await turn()).toBe(settled); } // an hour of steps a minute apart
    now += CONTENTION_COOLDOWN_MS;
    expect(await turn()).toBe(DECIDED);
    for (let i = 0; i < 5; i++) { now += CONTENTION_COOLDOWN_MS; await turn(); }
    expect(loads).toEqual([DECIDED]);
  });

  it("needs the room in more than one reading: a first clear one after a quiet spell is not enough", async () => {
    others = 3.2e9;
    const settled = await turn();
    others = 1e9;
    now += CONTENTION_COOLDOWN_MS;
    expect(await turn()).toBe(settled);
    now += CONTENTION_COOLDOWN_MS;
    expect(await turn()).toBe(DECIDED);
  });

  it("does not resize over readings that flicker around the line", async () => {
    others = 3.2e9;
    const settled = await turn();
    loads = [];
    for (let i = 0; i < 50; i++) {
      others = i % 2 ? 2.0e9 : 2.6e9;
      now += (i % 3) * 7 * MIN;
      expect(await turn()).toBe(settled);
    }
    expect(loads).toEqual([]);
  });

  it("grows on one reading when the model has to load anyway", async () => {
    others = 3.2e9;
    await turn();
    others = 1e9;
    loaded = 0;
    now += 40 * MIN;
    expect(await turn()).toBe(DECIDED);
  });

  it("does not grow into a size the next check would step down again: some of the memory came back, not enough", async () => {
    others = 8e9;
    const settled = await turn();
    others = 3.2e9;
    loaded = 0;
    now += 40 * MIN;
    expect(await turn()).toBe(settled);
    expect(loads).toEqual([settled, settled]);
  });

  it("does not take a model still loading for an unloaded one", async () => {
    others = 3.2e9;
    const settled = await turn();
    others = 1e9;
    now += 20_000;
    await fitAroundOtherPrograms(ROOT, MUSE, { ...readings(), ps: async () => ({ models: [embedder] }) });
    expect(appliedContext(ROOT, MUSE)).toBe(settled);
  });

  it("holds the same where Ollama's processes cannot be measured", async () => {
    measurable = false;
    await turn();
    others = 3.2e9;
    await paging();
    const settled = await turn();
    now += 120 * MIN;
    await turn();
    now += 120 * MIN;
    expect(await turn()).toBe(settled);
    others = 0.5e9;
    await turn();
    now += CONTENTION_COOLDOWN_MS;
    expect(await turn()).toBe(DECIDED);
  });
});

describe("the failure on file", () => {
  const stored = () => new ContextSizingStore(file).read(`${ROOT}|${MUSE}`)!;

  it("records the size and the memory measured, and a restart does not try it again", async () => {
    await turn();
    await paging();
    const settled = appliedContext(ROOT, MUSE)!;
    expect(stored()).toMatchObject({ numCtx: DECIDED, didNotHold: { numCtx: DECIDED, othersBytes: 1.5e9, ranAt: settled } });
    restart();
    expect(appliedContext(ROOT, MUSE)).toBe(settled);
    await decide(); // re-validated, same fingerprint
    now += 60 * MIN;
    expect(await turn()).toBe(settled);
  });

  it("is gone once the size comes back", async () => {
    others = 2.2e9;
    await turn();
    await paging();
    others = 0;
    restart();
    now += 60 * MIN;
    expect(await turn()).toBe(DECIDED);
    expect(stored().didNotHold).toBeUndefined();
  });

  it("does not outlive the decision it was measured against", async () => {
    await turn();
    await paging();
    version = "0.41.0";
    now += 10 * MIN;
    await decide();
    expect(appliedContext(ROOT, MUSE)).toBe(DECIDED);
  });

  it("a record from before it was kept reads as it was, under the same policy", async () => {
    const old = JSON.parse(readFileSync(file, "utf8")) as { entries: Record<string, { decidedAt: string }> };
    const entry = { ...old.entries[`${ROOT}|${MUSE}`], verification: "verified", verifiedAt: "2026-12-28T21:35:18.188Z", healthyDecodeTokPerSec: 981 };
    expect(entry).not.toHaveProperty("didNotHold");
    expect(SizingRecordSchema.safeParse(entry).success).toBe(true);
    writeFileSync(file, JSON.stringify({ version: 1, entries: { [`${ROOT}|${MUSE}`]: entry } }));
    restart();
    expect(appliedContext(ROOT, MUSE)).toBe(DECIDED);
    expect(await decide()).toMatchObject({ decidedAt: entry.decidedAt, healthyDecodeTokPerSec: 981 });
  });
});

describe("a quiet machine", () => {
  it("gets the largest window memory allows, and keeps it", async () => {
    for (let i = 0; i < 20; i++) { now += 11 * MIN; await turn(); }
    expect(loads).toEqual([DECIDED]);
  });

  it("runs a declared num_ctx that fits", async () => {
    rmSync(file);
    restart();
    await decide({}, "num_ctx 262144");
    expect(await turn()).toBe(262_144);
  });
});
