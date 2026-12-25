// POST /api/voices/setup/start: a clone worker brings Lite up before itself,
// and each way a start can end gets its own answer.
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StartOutcome } from "./process-control.js";
import type { VoiceTier } from "./tiers.js";

const steps: string[] = [];
let installed: Set<string>;
let healthy: Set<string>;
let outcomes: Record<string, StartOutcome | Error>;

vi.mock("./detection.js", async (original) => ({
  ...(await original<typeof import("./detection.js")>()),
  isInstalled: (tier: VoiceTier) => installed.has(tier.id),
  probeHealth: async (url: string) => {
    const id = TIERS.find((t) => t.healthUrl === url)!.id;
    steps.push(`probe ${id}`);
    return healthy.has(id) ? { ok: true, payload: { id } } : { ok: false };
  },
}));
vi.mock("./process-control.js", async (original) => ({
  ...(await original<typeof import("./process-control.js")>()),
  startTierAndWait: async (tier: VoiceTier) => {
    steps.push(`start ${tier.id}`);
    const outcome = outcomes[tier.id];
    if (outcome instanceof Error) throw outcome;
    return outcome ?? { ok: true };
  },
}));

const { TIERS } = await import("./tiers.js");
const { running } = await import("./state.js");
const { handleVoiceSetupRoutes } = await import("./handlers.js");

async function start(tier: string) {
  const out = {
    status: 0,
    body: "",
    writeHead(s: number) { out.status = s; return out; },
    setHeader() {},
    end(b?: string) { out.body = b ?? ""; },
  };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ tier }))]), { headers: {} });
  const url = new URL("http://x/api/voices/setup/start");
  const handled = await handleVoiceSetupRoutes("POST", url, req as never, out as never, {} as never, "owner" as never);
  expect(handled).toBe(true);
  return { status: out.status, data: JSON.parse(out.body) };
}

beforeEach(() => {
  steps.length = 0;
  installed = new Set(["lite", "studio", "studio-vox"]);
  healthy = new Set();
  outcomes = {};
  running.clear();
});

describe("voice setup start route", () => {
  it("refuses a tier that is not installed without probing or starting anything", async () => {
    installed.delete("lite");
    const r = await start("lite");
    expect(r.status).toBe(400);
    expect(r.data.error).toContain("is not installed yet");
    expect(steps).toEqual([]);
  });

  it("starts Lite before a clone worker, then the worker, and answers its pid", async () => {
    running.set("studio", { pid: 77 } as never);
    expect(await start("studio")).toEqual({ status: 200, data: { ok: true, pid: 77 } });
    expect(steps).toEqual(["probe lite", "start lite", "probe studio", "start studio"]);
  });

  it("leaves a healthy Lite alone", async () => {
    healthy.add("lite");
    expect((await start("studio-vox")).status).toBe(200);
    expect(steps).toEqual(["probe lite", "probe studio-vox", "start studio-vox"]);
  });

  it("stops at a Lite that will not start", async () => {
    outcomes.lite = { ok: false, reason: "timeout", pid: 5, logTail: "loading" };
    const r = await start("studio");
    expect(r.status).toBe(502);
    expect(r.data).toMatchObject({ reason: "timeout", logTail: "loading" });
    expect(r.data.error).toContain("requires Lite as a dispatcher, but Lite didn't report healthy");
    expect(steps).toEqual(["probe lite", "start lite"]);
  });

  it("asks for Lite to be installed first when it is missing", async () => {
    installed.delete("lite");
    const r = await start("studio");
    expect(r.status).toBe(400);
    expect(r.data.error).toContain("Lite isn't installed yet");
    expect(steps).toEqual([]);
  });

  it("answers a tier already up without starting it", async () => {
    healthy.add("lite");
    expect(await start("lite")).toEqual({ status: 200, data: { ok: true, already: true, healthPayload: { id: "lite" } } });
    expect(steps).toEqual(["probe lite"]);
  });

  it("tells a crash (502) from a timeout (504), and a throw is a 500", async () => {
    outcomes.lite = { ok: false, reason: "exited", exitCode: 1, logTail: "boom" };
    expect(await start("lite")).toMatchObject({ status: 502, data: { reason: "exited", logTail: "boom" } });
    outcomes.lite = { ok: false, reason: "timeout", pid: 5, logTail: "" };
    expect(await start("lite")).toMatchObject({ status: 504, data: { reason: "timeout" } });
    outcomes.lite = new Error("spawn failed");
    expect((await start("lite")).status).toBe(500);
  });
});
