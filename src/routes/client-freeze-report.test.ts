/**
 * The server.log lines for the freeze probe's reports: the attribution a
 * long frame carries (which script, invoked by what), the slow-input record,
 * one line per entry whatever the page sent, and a cap that frees up again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatFreezeEntry, logFreezeReport, resetFreezeReportWindow } from "./client-freeze-report.js";

beforeEach(() => resetFreezeReportWindow());
afterEach(() => vi.restoreAllMocks());

describe("formatFreezeEntry", () => {
  it("names the scripts that ran in a long frame", () => {
    const line = formatFreezeEntry({
      kind: "frame", ms: 6135, blockMs: 6085, renderMs: 40, t: "15:02:19.308",
      scripts: [{ ms: 5900, layoutMs: 3100, invoker: "WebSocket.onmessage", src: "/js/chat-render.js", fn: "renderMessage", pos: 1234 }],
    });
    expect(line).toBe(
      "[client-freeze] frame 6135ms block:6085ms render:40ms at:15:02:19.308"
      + " | 5900ms renderMessage @ /js/chat-render.js:1234 by WebSocket.onmessage layout:3100ms",
    );
  });

  it("says so when a long frame ran no script", () => {
    expect(formatFreezeEntry({ kind: "frame", ms: 900, scripts: [] }))
      .toContain("no script attributed (style/layout/GC)");
  });

  it("records how long a click waited and what it landed on", () => {
    expect(formatFreezeEntry({ kind: "input", event: "pointerdown", delayMs: 5400, ms: 5600, target: "textarea#chat-input", t: "15:02:20.001" }))
      .toBe("[client-freeze] input pointerdown waited 5400ms (total 5600ms) on:textarea#chat-input at:15:02:20.001");
  });

  it("says where typing went when it missed every text field, and what was pressed last", () => {
    expect(formatFreezeEntry({
      kind: "keymiss", count: 14, ms: 3200, focus: "body", pressed: "textarea#msg-input", pressedAgoMs: 400, t: "03:49:51.002",
    })).toBe("[client-freeze] keymiss 14 keys over 3200ms went to:body last-press:textarea#msg-input 400ms before at:03:49:51.002");
    // A short burst still counts: a stall-sized total is not what makes it real.
    expect(formatFreezeEntry({ kind: "keymiss", count: 3, ms: 90, focus: "button#send-btn" }))
      .toBe("[client-freeze] keymiss 3 keys over 90ms went to:button#send-btn");
  });

  it("drops a keymiss under three keys", () => {
    expect(formatFreezeEntry({ kind: "keymiss", count: 2, ms: 5000, focus: "body" })).toBeNull();
    expect(formatFreezeEntry({ kind: "keymiss", count: "lots", focus: "body" })).toBeNull();
  });

  it("keeps the existing longtask and freeze lines", () => {
    expect(formatFreezeEntry({ kind: "longtask", ms: 6239, where: "window", t: "05:45:31.359" }))
      .toBe("[client-freeze] longtask 6239ms in:window at:05:45:31.359");
    expect(formatFreezeEntry({ kind: "freeze", ms: 907 })).toBe("[client-freeze] freeze 907ms");
  });

  it("keeps a page-supplied string on one line", () => {
    const line = formatFreezeEntry({ kind: "input", event: "click", delayMs: 900, target: "div\n[server] fake line" });
    expect(line).not.toMatch(/[\r\n]/);
  });

  it("drops noise and malformed entries", () => {
    expect(formatFreezeEntry({ kind: "freeze", ms: 50 })).toBeNull();
    expect(formatFreezeEntry({ kind: "input", delayMs: 120, ms: 150 })).toBeNull();
    expect(formatFreezeEntry("nope")).toBeNull();
    expect(formatFreezeEntry(null)).toBeNull();
  });
});

describe("logFreezeReport", () => {
  it("caps a 10-minute window, then logs again once it rolls over", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t0 = 1_000_000;
    const batch = Array.from({ length: 10 }, () => ({ kind: "freeze", ms: 1000 }));
    let logged = 0;
    for (let i = 0; i < 20; i++) logged += logFreezeReport(batch, t0 + i);
    expect(logged).toBe(120);
    expect(logFreezeReport(batch, t0 + 30)).toBe(0);
    expect(logFreezeReport(batch, t0 + 10 * 60 * 1000 + 100)).toBe(10);
    expect(warn).toHaveBeenCalledTimes(130);
  });
});
