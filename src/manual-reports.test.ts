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
    writeFileSync(join(crashes, "2026-12-05T18-21-05-000Z.md"), "Private crash log and file paths");
    const preview = previewManualReport("desktop-crash", false)!;
    expect(preview).toMatchObject({ destination: null, draftId: null });
    expect(JSON.parse(preview.body)).toMatchObject({ component: "desktop", outcome: "unclean-exit", model: null });
    expect(preview.body).not.toContain("Private");
  });
});
