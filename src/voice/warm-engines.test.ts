// Voice models held between calls while "keep voice ready" is on, freed at the
// last call's end while it is off (as before this existed).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetWarmEnginesForTests, leaseEngine, leaseEngineSync, loadedEngineKeys, setKeepEnginesReady,
} from "./warm-engines.js";

afterEach(() => _resetWarmEnginesForTests());

describe("warm voice engines", () => {
  it("not kept: the last call's release frees the model", async () => {
    const free = vi.fn();
    const build = vi.fn(async () => ({ id: 1 }));
    const a = await leaseEngine("k", build, free);
    a.release();
    await Promise.resolve();
    expect(free).toHaveBeenCalledTimes(1);
    expect(loadedEngineKeys()).toEqual([]);
    await leaseEngine("k", build, free);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("kept: the next call gets the loaded model without building it again", async () => {
    setKeepEnginesReady(true);
    const free = vi.fn();
    const build = vi.fn(async () => ({ id: 1 }));
    const a = await leaseEngine("k", build, free);
    a.release();
    const b = await leaseEngine("k", build, free);
    expect(b.value).toBe(a.value);
    expect(build).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();
  });

  it("calls at the same time share one model, built once", async () => {
    const build = vi.fn(async () => ({ id: 1 }));
    const [a, b] = await Promise.all([leaseEngine("k", build, () => {}), leaseEngine("k", build, () => {})]);
    expect(a.value).toBe(b.value);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("is freed only when the last call lets go, and release is idempotent", async () => {
    const free = vi.fn();
    const a = await leaseEngine("k", async () => 1, free);
    const b = await leaseEngine("k", async () => 1, free);
    a.release();
    a.release();
    await Promise.resolve();
    expect(free).not.toHaveBeenCalled();
    b.release();
    await Promise.resolve();
    expect(free).toHaveBeenCalledTimes(1);
  });

  it("turning it off frees what no call is using and keeps what a call is", async () => {
    setKeepEnginesReady(true);
    const freeIdle = vi.fn();
    const freeBusy = vi.fn();
    (await leaseEngine("idle", async () => 1, freeIdle)).release();
    const busy = await leaseEngine("busy", async () => 2, freeBusy);
    setKeepEnginesReady(false);
    await Promise.resolve();
    expect(freeIdle).toHaveBeenCalledTimes(1);
    expect(freeBusy).not.toHaveBeenCalled();
    expect(loadedEngineKeys()).toEqual(["busy"]);
    busy.release();
    await Promise.resolve();
    expect(freeBusy).toHaveBeenCalledTimes(1);
  });

  it("a build that fails is not kept: the next call tries again", async () => {
    setKeepEnginesReady(true);
    const build = vi.fn().mockRejectedValueOnce(new Error("no gpu")).mockResolvedValueOnce(7);
    await expect(leaseEngine("k", build, () => {})).rejects.toThrow("no gpu");
    expect(loadedEngineKeys()).toEqual([]);
    expect((await leaseEngine("k", build, () => {})).value).toBe(7);
  });

  it("synchronous builds (sherpa-onnx) are held the same way", () => {
    setKeepEnginesReady(true);
    const free = vi.fn();
    const build = vi.fn(() => ({ id: 1 }));
    const a = leaseEngineSync("s", build, free);
    a.release();
    const b = leaseEngineSync("s", build, free);
    expect(b.value).toBe(a.value);
    expect(build).toHaveBeenCalledTimes(1);
    b.release();
    setKeepEnginesReady(false);
    return Promise.resolve().then(() => expect(free).toHaveBeenCalledTimes(1));
  });
});
