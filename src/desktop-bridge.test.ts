// Guards the LAX_DESKTOP_BRIDGE gate: with the desktop absent, a delete must
// resolve false IMMEDIATELY (caller falls back) and never send a message to a
// non-desktop IPC parent — otherwise every dev/test delete eats the 5s timeout.
// Also guards probeApp's loopback-only invariant: the probe window must never
// be pointed at a non-local URL.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

describe("desktop-bridge", () => {
  const prevFlag = process.env.LAX_DESKTOP_BRIDGE;
  const prevSend = process.send;

  beforeEach(() => { vi.resetModules(); });

  afterEach(() => {
    if (prevFlag === undefined) delete process.env.LAX_DESKTOP_BRIDGE;
    else process.env.LAX_DESKTOP_BRIDGE = prevFlag;
    process.send = prevSend;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is unavailable and resolves false without sending when the desktop flag is unset", async () => {
    delete process.env.LAX_DESKTOP_BRIDGE;
    const send = vi.fn();
    process.send = send as unknown as typeof process.send;
    const { desktopBridgeAvailable, desktopTrashItem } = await import("./desktop-bridge.js");
    expect(desktopBridgeAvailable()).toBe(false);
    expect(await desktopTrashItem("/tmp/whatever")).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("resolves true when main replies ok", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ type: string; id: number; path: string }> = [];
    process.send = ((m: { type: string; id: number; path: string }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { desktopTrashItem } = await import("./desktop-bridge.js");
    const p = desktopTrashItem("/tmp/app");
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("lax:trash-item");
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:trash-item-result", id: sent[0].id, ok: true });
    expect(await p).toBe(true);
  });

  it("resolves false when main replies not-ok", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ id: number }> = [];
    process.send = ((m: { id: number }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { desktopTrashItem } = await import("./desktop-bridge.js");
    const p = desktopTrashItem("/tmp/app");
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:trash-item-result", id: sent[0].id, ok: false });
    expect(await p).toBe(false);
  });

  // "Open file location" (routes/artifacts.ts): main shows the file and says
  // whether it could. Outside the desktop app nothing is sent.
  it("asks main to show a file in its folder and resolves with main's answer", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ type: string; id: number; path: string }> = [];
    process.send = ((m: { type: string; id: number; path: string }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { desktopRevealFile } = await import("./desktop-bridge.js");
    const shown = desktopRevealFile("/data/uploads/abc123.png");
    const gone = desktopRevealFile("/data/uploads/gone.png");
    expect(sent.map((m) => [m.type, m.path])).toEqual([["lax:reveal-file", "/data/uploads/abc123.png"], ["lax:reveal-file", "/data/uploads/gone.png"]]);
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:reveal-file-result", id: sent[1].id, ok: false });
    listener({ type: "lax:reveal-file-result", id: sent[0].id, ok: true });
    expect(await shown).toBe(true);
    expect(await gone).toBe(false);
    process.off("message", listener);
  });

  it("shows no file and sends nothing when the desktop flag is unset", async () => {
    delete process.env.LAX_DESKTOP_BRIDGE;
    const send = vi.fn();
    process.send = send as unknown as typeof process.send;
    const { desktopRevealFile } = await import("./desktop-bridge.js");
    expect(await desktopRevealFile("/data/uploads/abc123.png")).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("resolves false on reply timeout (caller falls back)", async () => {
    vi.useFakeTimers();
    process.env.LAX_DESKTOP_BRIDGE = "1";
    process.send = (() => true) as unknown as typeof process.send;
    const { desktopTrashItem } = await import("./desktop-bridge.js");
    const p = desktopTrashItem("/tmp/app");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p).toBe(false);
  });

  it("probeApp resolves null without sending when the bridge is absent (headless)", async () => {
    delete process.env.LAX_DESKTOP_BRIDGE;
    const send = vi.fn();
    process.send = send as unknown as typeof process.send;
    const { probeApp } = await import("./desktop-bridge.js");
    expect(await probeApp("http://127.0.0.1:3000/apps/x")).toBe(null);
    expect(send).not.toHaveBeenCalled();
  });

  it("probeApp resolves null when process.send is unavailable", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    process.send = undefined;
    const { probeApp } = await import("./desktop-bridge.js");
    expect(await probeApp("http://127.0.0.1:3000/apps/x")).toBe(null);
  });

  it("probeApp rejects non-loopback URLs without sending (invariant)", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const send = vi.fn(() => true);
    process.send = send as unknown as typeof process.send;
    const { probeApp } = await import("./desktop-bridge.js");
    expect(await probeApp("https://example.com/app")).toBe(null);
    expect(await probeApp("http://192.168.1.5:3000/apps/x")).toBe(null);
    expect(await probeApp("http://localhost.evil.com:3000/apps/x")).toBe(null);
    // Userinfo bypass: host is evil.com, the loopback text is user:pass. A
    // string-prefix check would wave these through and load a remote origin.
    expect(await probeApp("http://127.0.0.1:80@evil.com/")).toBe(null);
    expect(await probeApp("http://localhost:80@evil.com/")).toBe(null);
    expect(await probeApp("http://127.0.0.1:@evil.com/")).toBe(null);
    // https to a real loopback host is still rejected — app serving is http.
    expect(await probeApp("https://127.0.0.1:3000/apps/x")).toBe(null);
    expect(send).not.toHaveBeenCalled();
  });

  it("isLoopbackAppUrl accepts 127.0.0.1 and localhost; rejects the rest", async () => {
    const { isLoopbackAppUrl } = await import("./desktop-bridge.js");
    expect(isLoopbackAppUrl("http://127.0.0.1:7007/apps/x/index.html")).toBe(true);
    expect(isLoopbackAppUrl("http://localhost:4173/")).toBe(true);
    expect(isLoopbackAppUrl("http://127.0.0.1:80@evil.com/")).toBe(false);
    expect(isLoopbackAppUrl("https://127.0.0.1/")).toBe(false);
    expect(isLoopbackAppUrl("http://127.0.0.1.evil.com/")).toBe(false);
    expect(isLoopbackAppUrl("not a url")).toBe(false);
  });

  it("probeApp round-trips through main and resolves the probe result", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ type: string; id: number; url: string; timeoutMs: number; wantScreenshot?: boolean }> = [];
    process.send = ((m: { type: string; id: number; url: string; timeoutMs: number; wantScreenshot?: boolean }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { probeApp } = await import("./desktop-bridge.js");
    const p = probeApp("http://localhost:4173/", { wantScreenshot: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("lax:probe-app");
    expect(sent[0].url).toBe("http://localhost:4173/");
    expect(sent[0].timeoutMs).toBe(8_000); // default forwarded so main and server agree on the deadline
    expect(sent[0].wantScreenshot).toBe(true);
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:probe-app-result", id: sent[0].id, ok: true, booted: true, errors: [{ kind: "console", message: "boom", source: "app.js", line: 7 }] });
    expect(await p).toEqual({ booted: true, errors: [{ kind: "console", message: "boom", source: "app.js", line: 7 }], screenshotB64: undefined });
  });

  it("probeApp resolves null when main reports an internal failure (ok:false)", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ id: number }> = [];
    process.send = ((m: { id: number }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { probeApp } = await import("./desktop-bridge.js");
    const p = probeApp("http://127.0.0.1:4173/");
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:probe-app-result", id: sent[0].id, ok: false, booted: false, errors: [], error: "window construction failed" });
    expect(await p).toBe(null);
  });

  it("probeApp resolves null when main never replies (timeout + grace)", async () => {
    vi.useFakeTimers();
    process.env.LAX_DESKTOP_BRIDGE = "1";
    process.send = (() => true) as unknown as typeof process.send;
    const { probeApp } = await import("./desktop-bridge.js");
    const p = probeApp("http://127.0.0.1:4173/", { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(6_000); // 1s load deadline + 5s reply grace
    expect(await p).toBe(null);
  });

  it("desktopCaptureScreen resolves null without sending when the bridge is absent (headless CLI fallback)", async () => {
    delete process.env.LAX_DESKTOP_BRIDGE;
    const send = vi.fn();
    process.send = send as unknown as typeof process.send;
    const { desktopCaptureScreen } = await import("./desktop-bridge.js");
    expect(await desktopCaptureScreen({ scale: 0.5 })).toBe(null);
    expect(send).not.toHaveBeenCalled();
  });

  it("desktopCaptureScreen round-trips through main and decodes the base64 image", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ type: string; id: number; monitor?: number; format?: string; scale?: number }> = [];
    process.send = ((m: { type: string; id: number; monitor?: number; format?: string; scale?: number }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { desktopCaptureScreen } = await import("./desktop-bridge.js");
    const p = desktopCaptureScreen({ monitor: 1, format: "jpg", quality: 80, scale: 0.5 });
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("lax:capture-screen");
    expect(sent[0].monitor).toBe(1);
    expect(sent[0].format).toBe("jpg");
    const b64 = Buffer.from([1, 2, 3, 4]).toString("base64");
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:capture-screen-result", id: sent[0].id, ok: true, imageB64: b64, format: "jpg", width: 640, height: 400 });
    const result = await p;
    expect(result).not.toBeNull();
    expect(result!.format).toBe("jpg");
    expect(result!.width).toBe(640);
    expect(result!.height).toBe(400);
    expect(Array.from(result!.image)).toEqual([1, 2, 3, 4]);
  });

  it("desktopCaptureScreen resolves null when main reports a denial (ok:false) so the caller falls back to the CLI path", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: Array<{ id: number }> = [];
    process.send = ((m: { id: number }) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const onSpy = vi.spyOn(process, "on");
    const { desktopCaptureScreen } = await import("./desktop-bridge.js");
    const p = desktopCaptureScreen({ scale: 1 });
    const listener = onSpy.mock.calls.find((c) => c[0] === "message")![1] as (m: unknown) => void;
    listener({ type: "lax:capture-screen-result", id: sent[0].id, ok: false, error: "Screen Recording denied" });
    expect(await p).toBe(null);
  });

  it("desktopCaptureScreen resolves null on reply timeout (caller falls back)", async () => {
    vi.useFakeTimers();
    process.env.LAX_DESKTOP_BRIDGE = "1";
    process.send = (() => true) as unknown as typeof process.send;
    const { desktopCaptureScreen } = await import("./desktop-bridge.js");
    const p = desktopCaptureScreen({ scale: 0.5 });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await p).toBe(null);
  });

  // Main opens the workspace files the user clicks from the path the server
  // announces; it guessed <projectRoot>/workspace before, and on a machine whose
  // workspace is in Documents every click did nothing (2026-11-23).
  it("desktopAnnounceWorkspaceRoot tells main the workspace, and sends nothing outside the desktop", async () => {
    process.env.LAX_DESKTOP_BRIDGE = "1";
    const sent: unknown[] = [];
    process.send = ((m: unknown) => { sent.push(m); return true; }) as unknown as typeof process.send;
    const bridge = await import("./desktop-bridge.js");
    expect(bridge.desktopAnnounceWorkspaceRoot("C:\Users\me\Documents\Local Agent X\workspace")).toBe(true);
    expect(sent).toEqual([{ type: "lax:workspace-root", path: "C:\Users\me\Documents\Local Agent X\workspace" }]);

    delete process.env.LAX_DESKTOP_BRIDGE;
    expect(bridge.desktopAnnounceWorkspaceRoot("/elsewhere")).toBe(false);
    expect(sent).toHaveLength(1);
  });
});
