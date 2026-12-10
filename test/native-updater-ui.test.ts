// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// restart-wait.js loads first in app.html; update-banner.js calls into it.
const updateSource = readFileSync(join(here, "../public/js/restart-wait.js"), "utf8")
  + "\n" + readFileSync(join(here, "../public/js/update-banner.js"), "utf8");

function loadUI(options: {
  state?: Record<string, unknown>;
  server?: Record<string, unknown>;
  bridge?: boolean;
  getStateError?: Error;
  apply?: { ok: boolean; body: Record<string, unknown> } | Error;
  /** What /api/updates/running-work answers, call by call; the last repeats. */
  running?: Array<{ tasks: number; commands: number }>;
} = {}) {
  document.body.innerHTML =
    '<div id="update-banner" style="display:none"></div><div id="settings-update-status"></div>';
  sessionStorage.clear();
  const listeners: Array<(state: unknown) => void> = [];
  const install = vi.fn().mockResolvedValue(true);
  const check = vi.fn().mockResolvedValue(options.state || { phase: "idle", currentVersion: "1.0.0" });
  const getState = vi.fn().mockResolvedValue(options.state || { phase: "idle", currentVersion: "1.0.0" });
  if (options.getStateError) getState.mockRejectedValue(options.getStateError);
  const bridge = { install, check, getState, onState: vi.fn((cb) => listeners.push(cb)) };
  (window as any).desktop = options.bridge === false ? undefined : { nativeUpdater: bridge };
  const apiFetch = vi.fn(async (url: string) => {
    if (url === "/api/updates/running-work") {
      const running = options.running ?? [{ tasks: 0, commands: 0 }];
      return { ok: true, json: async () => (running.length > 1 ? running.shift() : running[0]) };
    }
    if (url === "/api/updates/apply") {
      const apply = options.apply ?? { ok: true, body: { ok: true } };
      if (apply instanceof Error) throw apply;
      return { ok: apply.ok, json: async () => apply.body };
    }
    return { ok: true, json: async () => options.server || { updateAvailable: false, localVersion: "1.0.0" } };
  });
  const factory = new Function(
    "apiFetch",
    "esc",
    `${updateSource}
     return { renderUpdateBanner, renderSettingsUpdate, nativeUpdaterInstall, laxCheckUpdates, laxRestartNow, laxCancelRestartWait };`,
  );
  const api = factory(apiFetch, (value: unknown) =>
    String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
  return { ...api, bridge, listeners, apiFetch };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("packaged native updater UI", () => {
  beforeEach(() => {
    delete (window as any)._laxNativeUpdaterSubscribed;
    delete (window as any)._laxNativeInstallerUrl;
    delete (window as any)._laxSettingsNativeInstallerUrl;
  });

  it("subscribes once and updates both surfaces from native progress", async () => {
    const ui = loadUI({
      state: { phase: "downloading", currentVersion: "1.0.0", availableVersion: "1.1.0", percent: 42.4 },
      server: { updateAvailable: true, remoteVersion: "9.0.0" },
    });
    await settle();
    expect(ui.bridge.onState).toHaveBeenCalledTimes(1);
    expect(ui.bridge.check).not.toHaveBeenCalled();
    expect(document.getElementById("update-banner")!.textContent).toContain("42%");
    expect(document.getElementById("settings-update-status")!.textContent).toContain("42%");
    expect(document.getElementById("update-banner")!.textContent).not.toContain("9.0.0");
    ui.listeners[0]({ phase: "ready", currentVersion: "1.0.0", availableVersion: "1.1.0" });
    expect(document.getElementById("update-banner")!.textContent).toContain("Restart to Update");
    expect(document.getElementById("settings-update-status")!.textContent).toContain("Restart to Update");
  });

  it("checks the native updater exactly once during a manual check", async () => {
    const ui = loadUI();
    await settle();
    expect(ui.bridge.check).not.toHaveBeenCalled();
    await ui.laxCheckUpdates(true);
    expect(ui.bridge.check).toHaveBeenCalledTimes(1);
  });

  it("renders an escaped error when the initial state read fails", async () => {
    loadUI({ getStateError: new Error("<state unavailable>") });
    await settle();
    const banner = document.getElementById("update-banner")!;
    expect(banner.textContent).toContain("state unavailable");
    expect(banner.textContent).toContain("Retry");
    expect(banner.innerHTML).toContain("&lt;state unavailable&gt;");
  });

  it("deduplicates Restart to Update while install is pending", async () => {
    let finish!: (value: boolean) => void;
    const ui = loadUI({ state: { phase: "ready", currentVersion: "1.0.0", availableVersion: "1.1.0" } });
    ui.bridge.install.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await settle();
    const first = ui.nativeUpdaterInstall();
    const second = ui.nativeUpdaterInstall();
    await settle();
    expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    finish(true);
    await Promise.all([first, second]);
  });

  // Restart to Update used to restart at once, cutting off a chat turn, a build
  // or a background command still running (restart-wait.js).
  describe("a restart waits for running work", () => {
    const ready = { phase: "ready", currentVersion: "1.0.0", availableVersion: "1.1.0" };

    it("waits while work runs, says what for, and restarts once it ends", async () => {
      vi.useFakeTimers();
      try {
        const ui = loadUI({ state: ready, running: [{ tasks: 2, commands: 1 }, { tasks: 1, commands: 0 }, { tasks: 0, commands: 0 }] });
        await vi.advanceTimersByTimeAsync(0);
        const done = ui.nativeUpdaterInstall();
        await vi.advanceTimersByTimeAsync(0);
        const banner = document.getElementById("update-banner")!;
        expect(banner.textContent).toContain("2 running tasks and 1 background command");
        expect(document.getElementById("settings-update-status")!.textContent).toContain("Restart now");
        expect(ui.bridge.install).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5000);
        expect(banner.textContent).toContain("1 running task");
        expect(ui.bridge.install).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5000);
        await done;
        expect(ui.bridge.install).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("restarts at once on Restart now", async () => {
      const ui = loadUI({ state: ready, running: [{ tasks: 1, commands: 0 }] });
      await settle();
      const done = ui.nativeUpdaterInstall();
      await settle();
      expect(ui.bridge.install).not.toHaveBeenCalled();
      ui.laxRestartNow();
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });

    it("does not restart on Cancel, and puts the banner back", async () => {
      const ui = loadUI({ state: ready, running: [{ tasks: 1, commands: 0 }] });
      await settle();
      const before = document.getElementById("update-banner")!.innerHTML;
      const done = ui.nativeUpdaterInstall();
      await settle();
      ui.laxCancelRestartWait();
      await done;
      expect(ui.bridge.install).not.toHaveBeenCalled();
      expect(document.getElementById("update-banner")!.innerHTML).toBe(before);
    });
  });

  describe("one restart for a shell update and a code update", () => {
    const ready = { phase: "ready", currentVersion: "1.0.0", availableVersion: "1.1.0" };
    const codeWaiting = { updateAvailable: true, remoteVersion: "1.1.0", remoteCommit: "abc1234" };
    const applyCalls = (ui: ReturnType<typeof loadUI>) =>
      ui.apiFetch.mock.calls.filter(([url]) => url === "/api/updates/apply");

    it("says so on the banner, then lands the code update before the installer restarts", async () => {
      const ui = loadUI({ state: ready, server: codeWaiting });
      await settle();
      expect(document.getElementById("update-banner")!.textContent).toContain("one restart finishes both");
      await ui.nativeUpdaterInstall();
      expect(applyCalls(ui)).toHaveLength(1);
      const applyOrder = ui.apiFetch.mock.invocationCallOrder[ui.apiFetch.mock.calls.findIndex(([url]) => url === "/api/updates/apply")];
      expect(applyOrder).toBeLessThan(ui.bridge.install.mock.invocationCallOrder[0]);
    });

    it.each([
      ["fails", { ok: false, body: { ok: false, error: "gate failed" } }],
      ["throws", new Error("offline")],
    ])("still installs the shell when the code update %s", async (_how, apply) => {
      const ui = loadUI({ state: ready, server: codeWaiting, apply });
      await settle();
      await ui.nativeUpdaterInstall();
      expect(applyCalls(ui)).toHaveLength(1);
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });

    it("goes straight to the installer when no code update is waiting", async () => {
      const ui = loadUI({ state: ready });
      await settle();
      expect(document.getElementById("update-banner")!.textContent).not.toContain("one restart");
      await ui.nativeUpdaterInstall();
      expect(applyCalls(ui)).toHaveLength(0);
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });
  });

  it("shows Retry and the installer fallback after a native error", async () => {
    loadUI({
      state: { phase: "error", currentVersion: "1.0.0", error: "<unsafe>" },
      server: { nativeUpdateRequired: true, nativeInstallerUrl: "https://example.test/update.dmg" },
    });
    await settle();
    const banner = document.getElementById("update-banner")!;
    expect(banner.textContent).toContain("Retry");
    expect(banner.textContent).toContain("Download Installer");
    expect(banner.innerHTML).toContain("&lt;unsafe&gt;");
    expect((window as any)._laxNativeInstallerUrl).toBe("https://example.test/update.dmg");
  });

  it("says in Settings why the desktop app cannot update itself", async () => {
    const reason = "This Linux install is not an AppImage, so the desktop app cannot update itself. To update it, run ./install.sh again in the Local Agent X folder.";
    loadUI({ state: { phase: "unavailable", currentVersion: "1.0.0", reason: `<b>${reason}</b>` } });
    await settle();
    const status = document.getElementById("settings-update-status")!;
    expect(status.textContent).toContain("You are up to date!");
    expect(status.textContent).toContain(`<b>${reason}</b>`);
    expect(status.querySelector("b")).toBeNull();
    expect(document.getElementById("update-banner")!.textContent).toBe("");
  });

  it("keeps the legacy installer flow when the bridge is absent", async () => {
    loadUI({
      bridge: false,
      server: { nativeUpdateRequired: true, nativeInstallerUrl: "https://example.test/update.exe" },
    });
    await settle();
    expect(document.getElementById("update-banner")!.textContent).toContain("Download Update");
    expect(document.getElementById("settings-update-status")!.textContent).toContain("Download Update");
  });
});
