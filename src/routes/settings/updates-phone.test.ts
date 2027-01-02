// The phone's update buttons over HTTP: for the phone alone, and a press carries nothing.
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const phone = vi.hoisted(() => ({
  phoneUpdateStatus: vi.fn(async () => ({ state: "current" })),
  startUpdateFromPhone: vi.fn((): string | null => null),
  restartNowFromPhone: vi.fn((_shown: string): { error: string; moreRunning?: true } | null => null),
  cancelRestartFromPhone: vi.fn((): string | null => null),
}));
vi.mock("../../update-from-phone.js", () => phone);
vi.mock("../../config.js", async (actual) => ({ ...await actual<object>(), getRuntimeConfig: () => ({ maxRequestBodyBytes: 10_000 }) }));

const { handleSettingsRoutes } = await import("./index.js");

async function ask(method: string, path: string, body = "", headers: Record<string, string> = { "x-lax-tunnel": "1" }, role = "operator") {
  let status = 0;
  let sent = "";
  const res = { writeHead: (s: number) => { status = s; return res; }, setHeader: () => res, getHeader: () => undefined, end: (b?: string) => { sent = b ?? ""; return res; }, headersSent: false } as unknown as ServerResponse;
  const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { headers }) as unknown as IncomingMessage;
  const handled = await handleSettingsRoutes(method, new URL(`http://x${path}`), req, res, {} as never, role as never);
  return { handled, status, body: sent ? JSON.parse(sent) as Record<string, unknown> : null };
}

const PRESSES = [
  ["start", phone.startUpdateFromPhone], ["restart-now", phone.restartNowFromPhone], ["cancel-restart", phone.cancelRestartFromPhone],
] as const;

beforeEach(() => { vi.clearAllMocks(); });

describe("/api/updates/phone", () => {
  it("answers the phone where the update stands", async () => {
    expect(await ask("GET", "/api/updates/phone")).toEqual({ handled: true, status: 200, body: { state: "current" } });
  });

  it.each(PRESSES)("%s runs on a bare press, and says why when it is refused", async (name, run: Mock) => {
    expect((await ask("POST", `/api/updates/phone/${name}`)).status).toBe(200);
    expect((await ask("POST", `/api/updates/phone/${name}`, "{}")).status).toBe(200);
    run.mockReturnValueOnce(name === "restart-now" ? { error: "not here" } : "not here");
    expect(await ask("POST", `/api/updates/phone/${name}`)).toMatchObject({ status: 409, body: { error: "not here" } });
    expect(run.mock.calls.flat().filter((sent) => sent !== "")).toEqual([]);
  });

  it.each(PRESSES)("%s with a version, channel, URL or path sent along runs nothing", async (name, run) => {
    for (const extra of ['{"version":"9.9.9"}', '{"channel":"beta"}', '{"url":"https://x.test/a.exe"}', '{"path":"C:/x"}', '{"force":true}', "[1]", "x"]) {
      expect((await ask("POST", `/api/updates/phone/${name}`, extra)).status, extra).toBe(400);
    }
    expect((await ask("POST", `/api/updates/phone/${name}?force=1`)).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it("Restart now alone takes the stamp of the work shown, and nothing beside it", async () => {
    phone.restartNowFromPhone.mockReturnValueOnce({ error: "More is running", moreRunning: true });
    expect(await ask("POST", "/api/updates/phone/restart-now", '{"over":"0a1b,2c3d"}')).toMatchObject({ status: 409, body: { error: "More is running", moreRunning: true } });
    expect(phone.restartNowFromPhone).toHaveBeenCalledExactlyOnceWith("0a1b,2c3d");
    for (const sent of ['{"over":1}', '{"over":"../x"}', '{"over":"0a","force":true}', "null"]) {
      expect((await ask("POST", "/api/updates/phone/restart-now", sent)).status, sent).toBe(400);
    }
    expect((await ask("POST", "/api/updates/phone/start", '{"over":"0a"}')).status).toBe(400);
    expect((await ask("POST", "/api/updates/phone/cancel-restart", '{"over":"0a"}')).status).toBe(400);
    expect(phone.restartNowFromPhone).toHaveBeenCalledOnce();
  });

  it.each(["user", "readonly", "agent"])("the phone's mark on a %s token's request opens nothing", async (role) => {
    expect((await ask("GET", "/api/updates/phone", "", { "x-lax-tunnel": "1" }, role)).status).toBe(403);
    for (const [name, run] of PRESSES) {
      expect((await ask("POST", `/api/updates/phone/${name}`, "", { "x-lax-tunnel": "1" }, role)).status).toBe(403);
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("is the phone's alone, and starts nothing on a GET", async () => {
    expect((await ask("POST", "/api/updates/phone/start", "", {})).status).toBe(403);
    expect((await ask("GET", "/api/updates/phone", "", {})).status).toBe(403);
    expect((await ask("GET", "/api/updates/phone/start")).handled).toBe(false);
    expect((await ask("POST", "/api/updates/phone/constructor")).handled).toBe(false);
    expect(phone.startUpdateFromPhone).not.toHaveBeenCalled();
  });
});
