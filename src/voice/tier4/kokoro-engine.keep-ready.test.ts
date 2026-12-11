// Kokoro is loaded once and reused by the next call while voice is kept ready;
// not kept, each call loads its own, as before. 2026-12-10: loading it was
// 0.9-4.8 s of every call's start.
import { afterEach, describe, expect, it, vi } from "vitest";

const fromPretrained = vi.fn(async () => ({ generate: vi.fn(async () => ({ audio: new Float32Array(1), sampling_rate: 24000 })) }));
vi.mock("kokoro-js", () => ({ KokoroTTS: { from_pretrained: fromPretrained } }));
vi.mock("./voice-clone-loader.js", () => ({
  configureHFCache: () => {},
  tier4ModelStatus: () => ({ cached: true, cacheDir: "x" }),
}));

const { createKokoroEngine } = await import("./kokoro-engine.js");
const { _resetWarmEnginesForTests, setKeepEnginesReady } = await import("../warm-engines.js");

afterEach(() => { _resetWarmEnginesForTests(); fromPretrained.mockClear(); });

const config = { device: "cpu", dtype: "q8" } as const;

describe("kokoro engine and keep voice ready", () => {
  it("kept: the second call reuses the loaded model", async () => {
    setKeepEnginesReady(true);
    const a = await createKokoroEngine({ config });
    await a.close();
    const b = await createKokoroEngine({ config });
    await b.synth("hi");
    expect(fromPretrained).toHaveBeenCalledTimes(1);
  });

  it("not kept: each call loads its own", async () => {
    const a = await createKokoroEngine({ config });
    await a.close();
    await createKokoroEngine({ config });
    expect(fromPretrained).toHaveBeenCalledTimes(2);
  });

  it("a closed engine refuses to speak even though the model stays loaded", async () => {
    setKeepEnginesReady(true);
    const a = await createKokoroEngine({ config });
    await a.close();
    await expect(a.synth("hi")).rejects.toThrow("closed");
  });
});
