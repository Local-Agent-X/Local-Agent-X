// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// restart-wait.js loads first in app.html; update-banner.js calls into it.
const updateSource = readFileSync(join(here, "../public/js/restart-wait.js"), "utf8")
  + "\n" + readFileSync(join(here, "../public/js/update-banner.js"), "utf8");

const progressBarSource = readFileSync(join(here, "../public/js/update-progress-bar.js"), "utf8");

type ApplyAnswer = { ok: boolean; body: Record<string, unknown> } | Error;

function loadUI(options: {
  state?: Record<string, unknown>;
  server?: Record<string, unknown>;
  bridge?: boolean;
  getStateError?: Error;
  apply?: ApplyAnswer | Promise<ApplyAnswer>;
  /** What /api/updates/running-work answers, call by call; the last repeats. */
  running?: Array<{ tasks: number; commands: number; installing?: true }>;
  /** Loads the real progress bar, with an install that stays at 50%. */
  progressBar?: boolean;
  /** The update check never gets an answer. */
  checkFails?: boolean;
  relaunchApp?: () => void;
} = {}) {
  document.body.innerHTML =
    '<div id="update-banner" style="display:none"></div><div id="settings-update-status"></div>';
  sessionStorage.clear();
  delete (window as any).watchUpdateProgress;
  const listeners: Array<(state: unknown) => void> = [];
  const install = vi.fn().mockResolvedValue(true);
  const check = vi.fn().mockResolvedValue(options.state || { phase: "idle", currentVersion: "1.0.0" });
  const getState = vi.fn().mockResolvedValue(options.state || { phase: "idle", currentVersion: "1.0.0" });
  if (options.getStateError) getState.mockRejectedValue(options.getStateError);
  const bridge = { install, check, getState, onState: vi.fn((cb) => listeners.push(cb)) };
  (window as any).desktop = options.bridge === false ? undefined : { nativeUpdater: bridge, relaunchApp: options.relaunchApp };
  const apiFetch = vi.fn(async (url: string) => {
    if (url === "/api/updates/running-work") {
      const running = options.running ?? [{ tasks: 0, commands: 0 }];
      return { ok: true, json: async () => (running.length > 1 ? running.shift() : running[0]) };
    }
    if (url === "/api/updates/progress") {
      return { ok: true, json: async () => ({ mode: "installing", runId: 1, percent: 50, label: "Installing" }) };
    }
    if (url === "/api/updates/apply") {
      const apply = await options.apply ?? { ok: true, body: { ok: true } };
      if (apply instanceof Error) throw apply;
      return { ok: apply.ok, json: async () => apply.body };
    }
    if (options.checkFails) throw new Error("offline");
    return { ok: true, json: async () => options.server || { updateAvailable: false, localVersion: "1.0.0" } };
  });
  const factory = new Function(
    "apiFetch",
    "esc",
    `${options.progressBar ? progressBarSource : ""}
     ${updateSource}
     if (typeof updateSummary === "undefined") var updateSummary = u => "Update available: v" + u.remoteVersion;
     return { bannerApplyUpdate, laxRelaunchToFinish, dismissUpdate, renderUpdateBanner, renderSettingsUpdate, nativeUpdaterInstall, laxCheckUpdates, laxRestartNow, laxCancelRestartWait };`,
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
      server: { updateAvailable: true, remoteVersion: "9.0.0", nativeUpdateRequired: true },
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
    const server = { updateAvailable: false, localVersion: "1.0.0", nativeUpdateRequired: true };

    it("waits while work runs, says what for, and restarts once it ends", async () => {
      vi.useFakeTimers();
      try {
        const ui = loadUI({ state: ready, server, running: [{ tasks: 2, commands: 1 }, { tasks: 1, commands: 0 }, { tasks: 0, commands: 0 }] });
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
      const ui = loadUI({ state: ready, server, running: [{ tasks: 1, commands: 0 }] });
      await settle();
      const done = ui.nativeUpdaterInstall();
      await settle();
      expect(ui.bridge.install).not.toHaveBeenCalled();
      ui.laxRestartNow();
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });

    it("offers no Restart now over an update being installed, and refuses one pressed before it was seen", async () => {
      const ui = loadUI({ state: ready, server, running: [{ tasks: 1, commands: 0 }, { tasks: 1, commands: 0, installing: true }] });
      await settle();
      void ui.nativeUpdaterInstall();
      await settle();
      const banner = document.getElementById("update-banner")!;
      expect(banner.textContent).toContain("Restart now");
      await ui.laxRestartNow();
      await settle();
      expect(ui.bridge.install).not.toHaveBeenCalled();
      expect(banner.textContent).toContain("an update being installed");
      expect(banner.textContent).not.toContain("Restart now");
      ui.laxCancelRestartWait();
    });

    it("does not restart on Cancel, and puts the banner back", async () => {
      const ui = loadUI({ state: ready, server, running: [{ tasks: 1, commands: 0 }] });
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

  // Every change to the desktop app publishes a new shell, often after the code
  // is out. Each one asked for a restart, so every update took two (2026-12-31).
  describe("a shell update the app does not need", () => {
    const shell = (phase: string) => ({ phase, currentVersion: "1.0.0", availableVersion: "1.1.0" });
    const banner = () => document.getElementById("update-banner")!;
    const status = () => document.getElementById("settings-update-status")!;

    it.each(["available", "downloading", "ready"])("never asks on its own (%s)", async (phase) => {
      const ui = loadUI({ state: { phase: "idle", currentVersion: "1.0.0" } });
      await settle();
      ui.listeners[0](shell(phase));
      expect(banner().textContent).toBe("");
      expect(banner().style.display).toBe("none");
    });

    it("does not flash up before the update check has answered", async () => {
      const ui = loadUI({ state: shell("ready") });
      ui.listeners[0](shell("ready"));
      expect(banner().textContent).toBe("");
      await settle();
      expect(banner().textContent).toBe("");
    });

    it("says in Settings that the next update installs it, and can install it now", async () => {
      const ui = loadUI({ state: shell("ready") });
      await settle();
      expect(status().textContent).toContain("You are up to date.");
      expect(status().textContent).toContain("installs by itself the next time an update restarts the app");
      expect(status().querySelector("button")!.textContent).toBe("Restart now");
      await ui.nativeUpdaterInstall();
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });

    it("leaves the code update on offer while it downloads", async () => {
      loadUI({ state: shell("downloading"), server: { updateAvailable: true, remoteVersion: "9.0.0" } });
      await settle();
      for (const surface of [banner(), status()]) expect(surface.textContent).toContain("9.0.0");
    });

    it.each([
      ["the browser engine is too old", { server: { updateAvailable: false, nativeUpdateRequired: true } }],
      ["code updates cannot be checked", { server: { updateAvailable: false, error: "blocked" } }],
      ["the check gets no answer", { checkFails: true }],
    ])("is asked about when %s", async (_why, options) => {
      loadUI({ state: shell("ready"), ...options });
      await settle();
      expect(banner().textContent).toContain("Restart to Update");
    });

    describe("once the code update is installed", () => {
      const server = { updateAvailable: true, remoteVersion: "9.0.0" };
      async function applied(relaunchApp = vi.fn()) {
        vi.stubGlobal("confirm", () => true);
        const ui = loadUI({
          state: { phase: "idle", currentVersion: "1.0.0" }, server, relaunchApp, progressBar: true,
          apply: { ok: true, body: { ok: true, fromCommit: "aaa", toCommit: "bbb" } },
        });
        await settle();
        await ui.bannerApplyUpdate();
        return { ui, relaunchApp };
      }
      afterEach(() => { vi.unstubAllGlobals(); });

      it("keeps the relaunch button while the shell downloads, and relaunches without it", async () => {
        const { ui, relaunchApp } = await applied();
        ui.listeners[0](shell("downloading"));
        for (const surface of [banner(), status()]) expect(surface.textContent).toContain("Quit & Relaunch");
        await ui.laxRelaunchToFinish();
        expect(relaunchApp).toHaveBeenCalledTimes(1);
        expect(ui.bridge.install).not.toHaveBeenCalled();
      });

      it("installs a shell that is ready by then in the same restart, and the code only once", async () => {
        const { ui, relaunchApp } = await applied();
        ui.listeners[0](shell("ready"));
        await ui.laxRelaunchToFinish();
        expect(ui.bridge.install).toHaveBeenCalledTimes(1);
        expect(relaunchApp).not.toHaveBeenCalled();
        expect(ui.apiFetch.mock.calls.filter(([url]: [string]) => url === "/api/updates/apply")).toHaveLength(1);
      });
    });

    it("does not draw over the progress bar while the code update installs", async () => {
      vi.stubGlobal("confirm", () => true);
      let finish!: (answer: ApplyAnswer) => void;
      const ui = loadUI({
        state: { phase: "idle", currentVersion: "1.0.0" }, server: { updateAvailable: true, remoteVersion: "9.0.0" }, progressBar: true,
        apply: new Promise<ApplyAnswer>(resolve => { finish = resolve; }),
      });
      await settle();
      const done = ui.bannerApplyUpdate();
      ui.listeners[0](shell("ready"));
      expect(banner().querySelector(".update-progress")).not.toBeNull();
      finish({ ok: true, body: { ok: true } });
      await done;
      vi.unstubAllGlobals();
    });
  });

  // The code update can take minutes to install. Work that began meanwhile used
  // to be cut off: running work was only looked at before it started.
  describe("work that starts while the code update installs", () => {
    const ready = { phase: "ready", currentVersion: "1.0.0", availableVersion: "1.1.0" };
    const codeWaiting = { updateAvailable: true, remoteVersion: "1.1.0", remoteCommit: "abc1234" };
    const banner = () => document.getElementById("update-banner")!;
    const status = () => document.getElementById("settings-update-status")!;
    const calls = (ui: ReturnType<typeof loadUI>, path: string) => ui.apiFetch.mock.calls.filter(([url]) => url === path).length;

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

    /** Clicks Restart to Update and stops with the code update still installing. */
    async function clickRestart(
      atClick = { tasks: 0, commands: 0 },
      opts: { click?: "nativeUpdaterInstall" | "laxRelaunchToFinish"; progressBar?: boolean; beforeClick?: (ui: ReturnType<typeof loadUI>) => void } = {},
    ) {
      let finishApply!: (answer: ApplyAnswer) => void;
      const running = [atClick];
      const ui = loadUI({
        state: ready, server: codeWaiting, running, progressBar: opts.progressBar,
        apply: new Promise<ApplyAnswer>(resolve => { finishApply = resolve; }),
      });
      await flush();
      opts.beforeClick?.(ui);
      const done = ui[opts.click ?? "nativeUpdaterInstall"]();
      await flush();
      const nowRunning = (tasks: number) => { running[0] = { tasks, commands: 0 }; };
      return { ui, done, finishApply, nowRunning };
    }

    const applied: ApplyAnswer = { ok: true, body: { ok: true } };

    function expectWaiting(ui: ReturnType<typeof loadUI>) {
      expect(ui.bridge.install).not.toHaveBeenCalled();
      for (const surface of [banner(), status()]) {
        expect(surface.textContent).toContain("Restarting once nothing is running (now: 1 running task)");
        expect([...surface.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Restart now", "Cancel"]);
      }
    }

    it.each<[string, ApplyAnswer]>([
      ["installed", applied],
      ["failed", { ok: false, body: { ok: false, error: "gate failed" } }],
      ["threw", new Error("offline")],
    ])("holds the restart once the code update %s, until that work ends", async (_how, answer) => {
      const { ui, done, finishApply, nowRunning } = await clickRestart();
      expect(calls(ui, "/api/updates/apply")).toBe(1);
      nowRunning(1);
      finishApply(answer);
      await flush();
      expectWaiting(ui);
      await flush(5000);
      expectWaiting(ui);
      nowRunning(0);
      await flush(5000);
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
      expect(calls(ui, "/api/updates/apply")).toBe(1);
    });

    it("restarts on Restart now", async () => {
      const { ui, done, finishApply, nowRunning } = await clickRestart();
      nowRunning(1);
      finishApply(applied);
      await flush();
      expectWaiting(ui);
      ui.laxRestartNow();
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
      expect(banner().textContent).toContain("Restarting…");
      expect(banner().textContent).not.toContain("Cancel");
    });

    it("does not restart on Cancel, and Restart to Update can be clicked again", async () => {
      const { ui, done, finishApply, nowRunning } = await clickRestart();
      nowRunning(1);
      finishApply(applied);
      await flush();
      expectWaiting(ui);
      ui.laxCancelRestartWait();
      await done;
      expect(ui.bridge.install).not.toHaveBeenCalled();
      for (const surface of [banner(), status()]) {
        const button = surface.querySelector("button")!;
        expect(button.textContent).toBe("Restart to Update");
        expect(button.disabled).toBe(false);
      }
      nowRunning(0);
      await ui.nativeUpdaterInstall();
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
      expect(calls(ui, "/api/updates/apply")).toBe(1);
    });

    it("asks again after a first wait already ended", async () => {
      const { ui, done, finishApply, nowRunning } = await clickRestart({ tasks: 1, commands: 0 });
      expectWaiting(ui);
      expect(calls(ui, "/api/updates/apply")).toBe(0);
      nowRunning(0);
      await flush(5000);
      expect(calls(ui, "/api/updates/apply")).toBe(1);
      expect(banner().textContent).not.toContain("Restart now");
      nowRunning(1);
      finishApply(applied);
      await flush();
      expectWaiting(ui);
      nowRunning(0);
      await flush(5000);
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });

    it.each(["nativeUpdaterInstall", "laxRelaunchToFinish"] as const)(
      "does not ask again after Restart now at the first prompt (%s)", async (click) => {
        const { ui, done, finishApply } = await clickRestart({ tasks: 1, commands: 0 }, { click });
        expectWaiting(ui);
        ui.laxRestartNow();
        await flush();
        expect(calls(ui, "/api/updates/apply")).toBe(1);
        expect(ui.bridge.install).not.toHaveBeenCalled();
        finishApply(applied);
        await flush();
        expect(ui.bridge.install).toHaveBeenCalledTimes(1);
        expect(banner().textContent).not.toContain("Restart now");
        await done;
      });

    it("asks once the code update is in when Quit & Relaunch found nothing running", async () => {
      const { ui, done, finishApply, nowRunning } = await clickRestart(undefined, { click: "laxRelaunchToFinish" });
      nowRunning(1);
      finishApply(applied);
      await flush();
      expectWaiting(ui);
      ui.laxRestartNow();
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
    });

    describe("with the progress bar drawn", () => {
      const dismiss = (ui: ReturnType<typeof loadUI>) => ui.dismissUpdate();

      it.each([
        ["not dismissed", undefined, false],
        ["dismissed before the click", dismiss, false],
        ["dismissed during the install", undefined, true],
      ])("Cancel leaves no progress text behind: banner %s", async (_how, beforeClick, dismissDuring) => {
        const { ui, done, finishApply, nowRunning } = await clickRestart(undefined, { progressBar: true, beforeClick });
        await flush(300);
        expect(status().textContent).toContain("Installing50%");
        if (dismissDuring) ui.dismissUpdate();
        nowRunning(1);
        finishApply(applied);
        await flush();
        expectWaiting(ui);
        ui.laxCancelRestartWait();
        await done;
        await flush(2000);
        const shown = beforeClick || dismissDuring ? [status()] : [banner(), status()];
        for (const surface of shown) {
          expect(surface.textContent).not.toContain("Installing");
          expect(surface.querySelector("button")!.textContent).toBe("Restart to Update");
          expect(surface.querySelector("button")!.disabled).toBe(false);
        }
        expect(banner().style.display).toBe(shown.length === 1 ? "none" : "");
        expect(banner().className).toBe(shown.length === 1 ? "" : "visible");
        nowRunning(0);
        await ui.nativeUpdaterInstall();
        expect(ui.bridge.install).toHaveBeenCalledTimes(1);
      });
    });

    it("restarts without asking when nothing started, however often it is clicked", async () => {
      const { ui, done, finishApply } = await clickRestart();
      expect(banner().querySelector("button")!.disabled).toBe(true);
      await ui.nativeUpdaterInstall();
      finishApply(applied);
      await done;
      expect(ui.bridge.install).toHaveBeenCalledTimes(1);
      expect(calls(ui, "/api/updates/apply")).toBe(1);
      expect(banner().textContent).not.toContain("Restart now");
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
