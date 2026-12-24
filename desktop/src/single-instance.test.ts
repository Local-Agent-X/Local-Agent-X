// `LocalAgentX.exe --quit` asks the running instance to quit the way the
// tray's Quit does. A restart from outside used to force-kill the app, which
// skipped every exit step and, with crash reports on, read as a crash.
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  lockFree: true,
  payloads: [] as unknown[],
  quit: 0,
  stuck: false,
  calls: [] as string[],
  secondInstance: null as null | ((e: unknown, argv: string[], cwd: string, data: unknown) => void),
}));
vi.mock("electron", () => ({
  app: {
    requestSingleInstanceLock: (payload: unknown) => { fake.payloads.push(payload); return fake.lockFree; },
    quit: () => { fake.quit++; },
    exit: (code: number) => { fake.calls.push(`exit ${code}`); },
    on: (event: string, fn: never) => { if (event === "second-instance") fake.secondInstance = fn; },
  },
}));
vi.mock("./server-process", () => ({ setQuitting: vi.fn() }));
vi.mock("./window", () => ({ isStuckOnSplash: () => fake.stuck, showWindow: () => { fake.calls.push("show"); } }));
vi.mock("./reconcile-build", () => ({ killReconcileStepsSync: () => { fake.calls.push("kill steps"); } }));

import { acquireSingleInstance } from "./single-instance";

beforeEach(() => { fake.lockFree = true; fake.payloads = []; fake.quit = 0; fake.stuck = false; fake.calls = []; fake.secondInstance = null; });

describe("a --quit launch", () => {
  it("signals the running instance and exits without becoming the app", async () => {
    fake.lockFree = false;
    const onQuit = vi.fn();
    expect(await acquireSingleInstance(onQuit, ["LocalAgentX.exe", "--quit"])).toBe(false);
    expect(fake.payloads).toEqual([{ tag: "quit" }]);
    expect(fake.quit).toBe(1);
    expect(fake.secondInstance).toBeNull();
    expect(onQuit).not.toHaveBeenCalled();
  });

  it("with nothing running, just exits", async () => {
    expect(await acquireSingleInstance(vi.fn(), ["LocalAgentX.exe", "--quit"])).toBe(false);
    expect(fake.quit).toBe(1);
  });
});

describe("an instance the crash-recovery task brought back", () => {
  it("answers a --quit launch and the owner's shortcut like any other", async () => {
    const onQuit = vi.fn();
    expect(await acquireSingleInstance(onQuit, ["LocalAgentX.exe", "--recover"])).toBe(true);
    expect(fake.secondInstance).not.toBeNull();
    fake.secondInstance!({}, [], "", { tag: "recover" });
    expect(onQuit).not.toHaveBeenCalled();
    fake.secondInstance!({}, [], "", { tag: "quit" });
    expect(onQuit).toHaveBeenCalledOnce();
  });
});

describe("the running instance", () => {
  it("quits the tray's way when a --quit launch asks, and only then", async () => {
    const onQuit = vi.fn();
    expect(await acquireSingleInstance(onQuit, ["LocalAgentX.exe"])).toBe(true);
    fake.secondInstance!({}, [], "", { tag: "shortcut-relaunch" });
    expect(onQuit).not.toHaveBeenCalled();
    fake.secondInstance!({}, [], "", { tag: "quit" });
    expect(onQuit).toHaveBeenCalledOnce();
  });
});

describe("a second launch while this instance is on the splash", () => {
  it("stops the running install or build before exiting, once stuck", async () => {
    await acquireSingleInstance(vi.fn(), ["LocalAgentX.exe"]);
    fake.stuck = true;
    fake.secondInstance!({}, [], "", { tag: "shortcut-relaunch" });
    expect(fake.calls).toEqual(["kill steps", "exit 0"]);
  });

  it("leaves the install or build alone while it is not stuck", async () => {
    await acquireSingleInstance(vi.fn(), ["LocalAgentX.exe"]);
    fake.secondInstance!({}, [], "", { tag: "shortcut-relaunch" });
    expect(fake.calls).toEqual(["show"]);
  });
});
