// "Keep voice ready": who decides (the user, or the machine when unset), where
// the held models sit, and that applying it reaches the voice actually in use.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyKeepVoiceReady, decideKeepReady, KEEP_READY_MIN_GPU_BYTES, KEEP_READY_MIN_RAM_BYTES,
  type KeepReadyDeps, type KeepReadyHardware,
} from "./keep-ready.js";
import type { ResolvedVoiceSettings } from "./voice-session/settings.js";
import { keepSidecarReady } from "./keep-ready.js";
import { _resetWarmEnginesForTests, keepEnginesReady } from "./warm-engines.js";

afterEach(() => _resetWarmEnginesForTests());

const GIB = 1024 ** 3;
const sidecar: ResolvedVoiceSettings = { engine: "python" };
const local: ResolvedVoiceSettings = { engine: "tier4" };
const edge: ResolvedVoiceSettings = { engine: "tier4", tier4Provider: "edge-tts" };
const bigGpu: KeepReadyHardware = { gpuBytes: 32 * GIB, ramBytes: 64 * GIB };
const smallGpu: KeepReadyHardware = { gpuBytes: 8 * GIB, ramBytes: 64 * GIB };
const noGpuSmallRam: KeepReadyHardware = { gpuBytes: null, ramBytes: 8 * GIB };

describe("keep voice ready: the decision", () => {
  it("unset, the sidecar on a big GPU keeps its model; on a small GPU it does not", () => {
    expect(decideKeepReady(undefined, sidecar, bigGpu)).toMatchObject({ on: true, auto: true, holds: "gpu" });
    expect(decideKeepReady(null, sidecar, smallGpu)).toMatchObject({ on: false, auto: true, holds: "gpu" });
  });

  it("the sidecar with no NVIDIA GPU runs on the CPU, so system memory decides", () => {
    expect(decideKeepReady(undefined, sidecar, { gpuBytes: null, ramBytes: 32 * GIB })).toMatchObject({ on: true, holds: "ram" });
    expect(decideKeepReady(undefined, sidecar, noGpuSmallRam)).toMatchObject({ on: false, holds: "ram" });
  });

  it("the in-process voices (Local, Edge) run on the CPU: system memory decides, not the GPU", () => {
    expect(decideKeepReady(undefined, local, smallGpu)).toMatchObject({ on: true, holds: "ram" });
    expect(decideKeepReady(undefined, edge, noGpuSmallRam)).toMatchObject({ on: false, holds: "ram" });
  });

  it("an in-process voice set to a GPU device is decided by GPU memory", () => {
    expect(decideKeepReady(undefined, { ...local, whisperDevice: "cuda" }, smallGpu)).toMatchObject({ on: false, holds: "gpu" });
    expect(decideKeepReady(undefined, { ...local, tier4Device: "dml" }, bigGpu)).toMatchObject({ on: true, holds: "gpu" });
  });

  it("the thresholds are the boundaries", () => {
    expect(decideKeepReady(undefined, sidecar, { gpuBytes: KEEP_READY_MIN_GPU_BYTES, ramBytes: 0 }).on).toBe(true);
    expect(decideKeepReady(undefined, sidecar, { gpuBytes: KEEP_READY_MIN_GPU_BYTES - 1, ramBytes: 0 }).on).toBe(false);
    expect(decideKeepReady(undefined, local, { gpuBytes: null, ramBytes: KEEP_READY_MIN_RAM_BYTES }).on).toBe(true);
    expect(decideKeepReady(undefined, local, { gpuBytes: null, ramBytes: KEEP_READY_MIN_RAM_BYTES - 1 }).on).toBe(false);
  });

  it("the user's choice wins over the machine either way", () => {
    expect(decideKeepReady(true, sidecar, smallGpu)).toMatchObject({ on: true, auto: false });
    expect(decideKeepReady(false, sidecar, bigGpu)).toMatchObject({ on: false, auto: false });
    expect(decideKeepReady(true, local, noGpuSmallRam)).toMatchObject({ on: true, auto: false });
  });
});

function deps(over: Partial<KeepReadyDeps>): KeepReadyDeps & { tellSidecar: ReturnType<typeof vi.fn>; prewarm: ReturnType<typeof vi.fn> } {
  return {
    setting: () => undefined,
    voiceSettings: () => local,
    hardware: async () => bigGpu,
    tellSidecar: vi.fn(async () => true),
    prewarm: vi.fn(async () => {}),
    ...over,
  } as KeepReadyDeps & { tellSidecar: ReturnType<typeof vi.fn>; prewarm: ReturnType<typeof vi.fn> };
}

describe("keep voice ready: applying it", () => {
  it("the sidecar voice is told to hold its model, and nothing loads in-process", async () => {
    const d = deps({ voiceSettings: () => sidecar });
    await applyKeepVoiceReady(d);
    expect(d.tellSidecar).toHaveBeenCalledWith(true);
    expect(d.prewarm).not.toHaveBeenCalled();
    expect(keepSidecarReady()).toBe(true);
    // The in-process engines are not the voice in use: they hold nothing.
    expect(keepEnginesReady()).toBe(false);
  });

  it("turned off, the sidecar is told to free it", async () => {
    const d = deps({ voiceSettings: () => sidecar, setting: () => false });
    await applyKeepVoiceReady(d);
    expect(d.tellSidecar).toHaveBeenCalledWith(false);
    expect(keepSidecarReady()).toBe(false);
  });

  it("Local and Edge load their models ahead of the first call", async () => {
    for (const s of [local, edge]) {
      const d = deps({ voiceSettings: () => s });
      await applyKeepVoiceReady(d);
      expect(d.prewarm).toHaveBeenCalledWith(s);
      expect(keepEnginesReady()).toBe(true);
      expect(keepSidecarReady()).toBe(false);
    }
  });

  it("switching from the sidecar to an in-process voice frees the sidecar's model", async () => {
    await applyKeepVoiceReady(deps({ voiceSettings: () => sidecar }));
    const d = deps({ voiceSettings: () => local });
    await applyKeepVoiceReady(d);
    expect(d.tellSidecar).toHaveBeenCalledWith(false);
    expect(keepSidecarReady()).toBe(false);
  });

  // The sidecar on port 7008 is shared by every server on the machine. A second
  // server (an isolated boot check, an eval) runs the default in-process voice,
  // and telling the sidecar to free its model unloaded the app's: the next call
  // waited 4.5 s for it (2026-12-16).
  it("a server that never held the sidecar leaves it alone", async () => {
    await applyKeepVoiceReady(deps({ voiceSettings: () => sidecar, setting: () => false }));
    for (const s of [local, edge, { ...local, mode: "realtime" as const }]) {
      const d = deps({ voiceSettings: () => s });
      await applyKeepVoiceReady(d);
      expect(d.tellSidecar).not.toHaveBeenCalled();
    }
  });

  it("off, or the realtime voice (no local models), loads nothing ahead", async () => {
    const off = deps({ setting: () => false });
    await applyKeepVoiceReady(off);
    expect(off.prewarm).not.toHaveBeenCalled();
    const realtime = deps({ voiceSettings: () => ({ ...local, mode: "realtime" }) });
    await applyKeepVoiceReady(realtime);
    expect(realtime.prewarm).not.toHaveBeenCalled();
  });

  it("a failed load ahead of a call is logged, not thrown: the call loads as before", async () => {
    const d = deps({ prewarm: vi.fn(async () => { throw new Error("disk"); }) });
    await expect(applyKeepVoiceReady(d)).resolves.toMatchObject({ on: true });
  });
});
