import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Response } from "undici";
import { PROVIDERS } from "./providers/registry.js";
import { canonicalFetch } from "./tools/web-egress.js";
import {
  manualReportOptions, previewManualReport, recordManualReportFailure,
  sendManualReport, setManualReportsEnabled,
} from "./manual-reports.js";

vi.mock("./tools/web-egress.js", () => ({ canonicalFetch: vi.fn() }));
vi.mock("./local-only-policy.js", () => ({
  isLocalOnlyMode: () => process.env.TEST_REPORT_LOCAL_ONLY === "1",
}));

let dir: string;
const destination = "https://reports.example.test/submit";
const model = PROVIDERS.anthropic.models[0]!;
/** A crash report's file name, as the desktop app writes it. */
const crashName = (at: number) => `${new Date(at).toISOString().replace(/[:.]/g, "-")}.md`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-manual-reports-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  vi.stubEnv("LAX_MANUAL_REPORT_URL", destination);
  vi.mocked(canonicalFetch).mockReset().mockResolvedValue(new Response(null, { status: 204 }));
});

afterEach(() => {
  setManualReportsEnabled(false);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("manual reports", () => {
  it("collects only after opt-in and submits exactly the confirmed preview once", async () => {
    recordManualReportFailure("blocked", "browser", "browser-download", model);
    expect(manualReportOptions()).toMatchObject({ enabled: false, recent: [] });
    setManualReportsEnabled(true);
    expect(manualReportOptions().recent).toEqual([]);
    recordManualReportFailure("blocked", "browser", "browser-download", model);
    const event = manualReportOptions().recent[0]!;
    const draft = previewManualReport(event.id, true)!;
    expect(JSON.parse(draft.body)).toEqual({
      schemaVersion: 1, appVersion: expect.any(String), os: process.platform,
      component: "tool", outcome: "blocked", model, tool: "browser",
      gate: "browser-download", possibleFalseAlarm: true,
    });
    expect(canonicalFetch).not.toHaveBeenCalled();
    expect(await sendManualReport(draft.draftId!)).toBe("sent");
    expect(canonicalFetch).toHaveBeenCalledWith(destination, expect.objectContaining({
      body: draft.body, method: "POST", maxRedirects: 0,
    }));
    expect(await sendManualReport(draft.draftId!)).toBe("invalid");
    expect(canonicalFetch).toHaveBeenCalledTimes(1);
  });

  it("drops private labels and invalidates a preview on opt-out or a destination change", async () => {
    setManualReportsEnabled(true);
    recordManualReportFailure("blocked", "private-tool-name", "private-gate", "private-model");
    const draft = previewManualReport(manualReportOptions().recent[0]!.id, false)!;
    expect(draft.body).not.toContain("private-");
    expect(JSON.parse(draft.body)).toMatchObject({ model: null, tool: "other", gate: "unknown" });
    vi.stubEnv("LAX_MANUAL_REPORT_URL", "https://different.example.test/submit");
    expect(await sendManualReport(draft.draftId!)).toBe("invalid");
    vi.stubEnv("LAX_MANUAL_REPORT_URL", destination);
    vi.stubEnv("TEST_REPORT_LOCAL_ONLY", "1");
    expect(await sendManualReport(draft.draftId!)).toBe("invalid");
    setManualReportsEnabled(false);
    expect(await sendManualReport(draft.draftId!)).toBe("invalid");
    expect(manualReportOptions().recent).toEqual([]);
    expect(canonicalFetch).not.toHaveBeenCalled();
  });

  it("never reads a crash report's contents into its preview", () => {
    setManualReportsEnabled(true);
    vi.stubEnv("LAX_MANUAL_REPORT_URL", "");
    const crashes = join(dir, "crash-reports");
    mkdirSync(crashes);
    const name = crashName(Date.now() - 60_000);
    writeFileSync(join(crashes, name), "Private crash log and file paths");
    const preview = previewManualReport(`desktop-crash:${name}`, false)!;
    expect(preview).toMatchObject({ destination: null, draftId: null });
    expect(JSON.parse(preview.body)).toMatchObject({ component: "desktop", outcome: "unclean-exit", model: null, day: name.slice(0, 10) });
    expect(preview.body).not.toContain("Private");
  });

  // Any crash file ever written stood as one undated event forever, and could
  // be sent again and again.
  it("lists each recent crash once, drops old ones, and drops one once it is sent", async () => {
    setManualReportsEnabled(true);
    const crashes = join(dir, "crash-reports");
    mkdirSync(crashes);
    const recent = crashName(Date.now() - 60_000);
    writeFileSync(join(crashes, recent), "x");
    writeFileSync(join(crashes, crashName(Date.now() - 30 * 24 * 60 * 60_000)), "x");
    expect(manualReportOptions().recent.map((e) => e.id)).toEqual([`desktop-crash:${recent}`]);
    const draft = previewManualReport(`desktop-crash:${recent}`, false)!;
    expect(await sendManualReport(draft.draftId!)).toBe("sent");
    expect(manualReportOptions().recent).toEqual([]);
    expect(previewManualReport(`desktop-crash:${recent}`, false)).toBeNull();
  });
});
