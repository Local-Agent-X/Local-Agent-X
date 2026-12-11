// GET /api/voices/keep-ready answers what the Settings switch shows; every
// other request passes through to the next route.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../voice/keep-ready.js", () => ({
  describeKeepVoiceReady: async () => ({ on: true, auto: true, holds: "gpu", reason: "32 GB of GPU memory (room to spare)" }),
}));

const { handleKeepVoiceReadyRoutes } = await import("./keep-ready-route.js");

function res() {
  const r = { status: 0, body: "", headers: {} as Record<string, unknown> };
  return Object.assign(r, {
    writeHead(s: number, h?: Record<string, unknown>) { r.status = s; Object.assign(r.headers, h ?? {}); return this; },
    setHeader(k: string, v: unknown) { r.headers[k] = v; },
    end(b?: string) { r.body = b ?? ""; },
  });
}

const call = (method: string, path: string, out = res()) =>
  handleKeepVoiceReadyRoutes(method, new URL(`http://x${path}`), { headers: {} } as never, out as never, {} as never, "owner" as never);

describe("keep voice ready route", () => {
  it("answers the decision", async () => {
    const out = res();
    expect(await call("GET", "/api/voices/keep-ready", out)).toBe(true);
    expect(out.status).toBe(200);
    expect(JSON.parse(out.body)).toMatchObject({ on: true, auto: true, holds: "gpu" });
  });

  it("leaves every other request to the next route", async () => {
    expect(await call("POST", "/api/voices/keep-ready")).toBe(false);
    expect(await call("GET", "/api/voices/setup/status")).toBe(false);
  });
});
