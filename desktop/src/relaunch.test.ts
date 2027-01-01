// A restart to finish an update installs a downloaded desktop shell in the same
// go. Left out, the shell asked for a second restart right after the first.
import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const shell = vi.hoisted(() => ({ ready: false }));

vi.mock("electron", () => ({
  app: { relaunch: () => { calls.push("relaunch"); }, exit: () => { calls.push("exit"); } },
}));
vi.mock("./native-updater", () => ({
  installReadyShellUpdate: async () => { if (shell.ready) calls.push("install"); return shell.ready; },
}));
vi.mock("./server-process", () => ({
  setQuitting: () => { calls.push("quitting"); },
  stopServer: async () => { await Promise.resolve(); calls.push("server stopped"); },
}));

import { relaunchApp } from "./relaunch";

beforeEach(() => { calls.length = 0; });

it("stops the server before it relaunches, when no shell update is downloaded", async () => {
  shell.ready = false;
  await relaunchApp();
  expect(calls).toEqual(["quitting", "server stopped", "relaunch", "exit"]);
});

it("leaves the restart to the installer when a shell update is downloaded", async () => {
  shell.ready = true;
  await relaunchApp();
  expect(calls).toEqual(["install"]);
});
