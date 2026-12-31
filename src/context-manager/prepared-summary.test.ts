import { afterEach, describe, expect, it, vi } from "vitest";
import { PreparedSummaries } from "./prepared-summary.js";

afterEach(() => { vi.unstubAllEnvs(); });

const deferred = () => {
  let resolve!: (v: string | null) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<string | null>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

describe("PreparedSummaries", () => {
  it("hands back the summary once it is written, and while it is being written", async () => {
    const store = new PreparedSummaries<number>();
    const d = deferred();
    store.start("a", 7, () => d.promise);
    expect(store.get("a")).toMatchObject({ cut: 7 });
    expect(store.get("a")!.text).toBeUndefined();
    d.resolve("the gist");
    expect(await store.get("a")!.written).toBe("the gist");
    expect(store.get("a")!.text).toBe("the gist");
  });

  it("a write that rejects, throws or returns nothing is one failure, never a rejection, and leaves nothing behind", async () => {
    const store = new PreparedSummaries<number>();
    const writes = [async () => { throw new Error("down"); }, () => { throw new Error("sync"); }, async () => null, async () => ""];
    for (const write of writes) {
      const onFailed = vi.fn();
      expect(await store.start("a", 1, write, { onFailed })!.written).toBeNull();
      expect(onFailed).toHaveBeenCalledTimes(1);
      expect(store.get("a")).toBeNull();
    }
  });

  it("given up: the writer is told, nothing is kept, and it is no failure", async () => {
    const store = new PreparedSummaries<number>();
    const onFailed = vi.fn();
    const giveUp = new AbortController();
    const d = deferred();
    let told: AbortSignal | undefined;
    const entry = store.start("a", 1, (signal) => { told = signal; return d.promise; }, { signal: giveUp.signal, onFailed })!;
    giveUp.abort();
    expect(told!.aborted).toBe(true);
    expect(store.get("a"), "gone at once, before the call has returned").toBeNull();
    d.resolve("too late");
    expect(await entry.written).toBeNull();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("a finished summary outlives the signal that could have stopped it", async () => {
    const store = new PreparedSummaries<number>();
    const giveUp = new AbortController();
    await store.start("a", 1, async () => "done", { signal: giveUp.signal })!.written;
    giveUp.abort();
    expect(store.get("a")?.text).toBe("done");
  });

  it("one per key: a new one stops the last, whose end does not touch it", async () => {
    const store = new PreparedSummaries<number>();
    const first = deferred();
    const onFailed = vi.fn();
    const old = store.start("a", 1, () => first.promise, { onFailed })!;
    store.start("a", 2, async () => "second");
    first.reject(new Error("aborted"));
    await old.written;
    expect(onFailed).not.toHaveBeenCalled();
    expect(await store.get("a")!.written).toBe("second");
  });

  it("keeps at most its cap, dropping the oldest touched", async () => {
    const store = new PreparedSummaries<number>(2);
    store.start("a", 1, async () => "a");
    store.start("b", 2, async () => "b");
    store.get("a");
    store.start("c", 3, async () => "c");
    expect(store.get("b")).toBeNull();
    expect(store.get("a")).not.toBeNull();
    expect(store.get("c")).not.toBeNull();
  });

  it("LAX_LLM_COMPACTION=0 writes nothing and uses nothing", async () => {
    const store = new PreparedSummaries<number>();
    await store.start("a", 1, async () => "a")!.written;
    vi.stubEnv("LAX_LLM_COMPACTION", "0");
    const write = vi.fn(async () => "b");
    expect(store.start("b", 1, write)).toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(store.get("a")).toBeNull();
  });
});
