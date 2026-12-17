import { describe, expect, it } from "vitest";
import { callSystemTiers, createCallSystem, type CallSystemDeps } from "./call-system.js";
import { tierById, type VoiceTier } from "./tiers.js";
import type { StartOutcome } from "./process-control.js";
import { agentDeniedRouteFor } from "../../../rbac-agent-denials.js";
import { isDeviceAllowedPath } from "../../../broker-transport/device-paths.js";
import { VOICE_ENGINE_START_PATH, VOICE_SYSTEM_PATH, VOICE_SYSTEM_START_PATH } from "../../../broker-transport/vendor/voice.js";

const lite = tierById("lite")!;
const vox = tierById("studio-vox")!;

describe("the voice system a call needs", () => {
  it("is the saved voice's: a cloned voice adds its engine after Lite, the in-process engine needs none", () => {
    expect(callSystemTiers("python", "vx:optimus")?.map((t) => t.id)).toEqual(["lite", "studio-vox"]);
    expect(callSystemTiers("python", "cb:optimus")?.map((t) => t.id)).toEqual(["lite", "studio"]);
    expect(callSystemTiers("python", "am_onyx")?.map((t) => t.id)).toEqual(["lite"]);
    expect(callSystemTiers("python", undefined)?.map((t) => t.id)).toEqual(["lite"]);
    expect(callSystemTiers("tier4", "vx:optimus")).toBeNull();
  });
});

function fake(over: Partial<CallSystemDeps> & { up?: Set<string> } = {}) {
  const up = over.up ?? new Set<string>();
  const started: string[] = [];
  let release: (o: StartOutcome) => void = () => {};
  const deps: CallSystemDeps = {
    tiers: () => [lite, vox],
    engines: () => [],
    installed: () => true,
    healthy: async (t: VoiceTier) => up.has(t.id),
    start: (t: VoiceTier) => {
      started.push(t.id);
      return new Promise<StartOutcome>((r) => { release = (o) => { if (o.ok) up.add(t.id); r(o); }; });
    },
    ...over,
  };
  return { system: createCallSystem(deps), started, up, finish: (o: StartOutcome) => release(o) };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("reading and starting it from the phone", () => {
  it("says stopped, then starting at once, then running once each part is up, in order", async () => {
    const f = fake();
    expect(await f.system.status()).toMatchObject({ state: "stopped", label: vox.label });
    expect(await f.system.start()).toMatchObject({ state: "starting", label: vox.label });
    expect(f.started).toEqual(["lite"]);
    f.finish({ ok: true });
    await settle();
    expect(f.started).toEqual(["lite", "studio-vox"]);
    f.finish({ ok: true });
    await settle();
    expect(await f.system.status()).toMatchObject({ state: "running", label: vox.label });
  });

  it("does not start twice while a start is under way", async () => {
    const f = fake();
    await f.system.start();
    expect(await f.system.start()).toMatchObject({ state: "starting", label: vox.label });
    expect(f.started).toEqual(["lite"]);
  });

  it("reports a failed start with what happened, and a new start clears it", async () => {
    const f = fake();
    await f.system.start();
    f.finish({ ok: false, reason: "exited", exitCode: 1, logTail: "Traceback: boom" });
    await settle();
    const failed = await f.system.status();
    expect(failed.state).toBe("failed");
    expect(failed.message).toContain("crashed on startup");
    expect(failed.message).not.toContain("Traceback");
    expect(f.started).toEqual(["lite"]);
    expect((await f.system.start()).state).toBe("starting");
  });

  it("starts nothing that is running, not installed, or built in", async () => {
    const running = fake({ up: new Set(["lite", "studio-vox"]) });
    expect((await running.system.start()).state).toBe("running");
    const missing = fake({ installed: (t) => t.id !== "studio-vox" });
    const s = await missing.system.start();
    expect(s.state).toBe("not-installed");
    expect(s.message).toContain(vox.label);
    const builtIn = fake({ tiers: () => null });
    expect(await builtIn.system.start()).toMatchObject({ state: "built-in", label: "Built-in voice" });
    expect([...running.started, ...missing.started, ...builtIn.started]).toEqual([]);
  });
});

// A cloned voice's engine can be got ready from the phone before the voice is
// picked: the saved voice here needs only Lite.
describe("starting one engine by name", () => {
  const studio = tierById("studio")!;
  const engines = (installed = new Set(["lite", "studio-vox"]), up = new Set(["lite"])) =>
    fake({ tiers: () => [lite], engines: () => [lite, vox, studio], installed: (t) => installed.has(t.id), up });

  it("lists every installed engine with its own state", async () => {
    const f = engines();
    expect((await f.system.status()).engines).toEqual([
      { id: "lite", label: lite.label, state: "running" },
      { id: "studio-vox", label: vox.label, state: "stopped" },
    ]);
  });

  it("starts the clone engine after Lite, says starting at once, then running", async () => {
    const f = engines();
    const now = await f.system.startEngine("studio-vox");
    expect(now?.engines?.find((e) => e.id === "studio-vox")?.state).toBe("starting");
    expect(f.started).toEqual(["lite"]);
    f.finish({ ok: true });
    await settle();
    expect(f.started).toEqual(["lite", "studio-vox"]);
    f.finish({ ok: true });
    await settle();
    expect((await f.system.status()).engines?.find((e) => e.id === "studio-vox")?.state).toBe("running");
  });

  it("keeps a failure on that engine, without the log, until the next start", async () => {
    const f = engines(undefined, new Set(["lite"]));
    await f.system.startEngine("studio-vox");
    f.finish({ ok: true });
    await settle();
    f.finish({ ok: false, reason: "exited", exitCode: 1, logTail: "Traceback: boom" });
    await settle();
    const vx = (await f.system.status()).engines?.find((e) => e.id === "studio-vox");
    expect(vx?.state).toBe("failed");
    expect(vx?.message).toContain("crashed on startup");
    expect(vx?.message).not.toContain("Traceback");
  });

  it("starts nothing for an engine that is not installed, unknown, or already up or starting", async () => {
    const f = engines();
    expect(await f.system.startEngine("studio")).toBeNull();
    expect(await f.system.startEngine("native")).toBeNull();
    expect(await f.system.startEngine("../../x")).toBeNull();
    expect((await f.system.startEngine("lite"))?.engines?.[0]?.state).toBe("running");
    await f.system.startEngine("studio-vox");
    await f.system.startEngine("studio-vox");
    expect(f.started).toEqual(["lite"]);
  });
});

// The phone may reach these two paths and no other voice-setup route; the agent
// may reach none of them (it is refused all of /api/voices/setup).
describe("who can reach it", () => {
  it("the paired phone, and only these paths of voice setup", () => {
    expect(isDeviceAllowedPath(VOICE_SYSTEM_PATH)).toBe(true);
    expect(isDeviceAllowedPath(VOICE_SYSTEM_START_PATH)).toBe(true);
    expect(isDeviceAllowedPath(VOICE_ENGINE_START_PATH)).toBe(true);
    for (const p of ["/api/voices/setup/status", "/api/voices/setup/start", "/api/voices/setup/install", "/api/voices/setup/repair", "/api/voices/setup/stop", "/api/voices/doctor"]) {
      expect(isDeviceAllowedPath(p), p).toBe(false);
    }
  });

  it("never the agent", () => {
    expect(agentDeniedRouteFor(VOICE_SYSTEM_PATH)?.prefix).toBe("/api/voices/setup");
    expect(agentDeniedRouteFor(VOICE_SYSTEM_START_PATH)?.prefix).toBe("/api/voices/setup");
    expect(agentDeniedRouteFor(VOICE_ENGINE_START_PATH)?.prefix).toBe("/api/voices/setup");
  });
});
