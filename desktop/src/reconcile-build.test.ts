/**
 * The native-module rebuild after a Node ABI mismatch: how its npm is started,
 * and what ends it. spawn and taskkill are stood in, so no npm runs.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { killReconcileStepsSync, rebuildNativeModules } from "./reconcile-build";

interface Launch {
  command: string;
  args: string[];
  options: { cwd?: string; shell?: boolean; windowsHide?: boolean };
  child: EventEmitter & { stderr: EventEmitter };
}
const h = vi.hoisted(() => ({ launches: [] as Launch[], commands: [] as string[] }));

vi.mock("child_process", () => {
  const spawn = (command: string, args: string[], options: Launch["options"]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 4242 });
    h.launches.push({ command, args, options, child });
    return child;
  };
  const api = { spawn, execSync: (command: string) => { h.commands.push(command); } };
  return { ...api, default: api };
});
vi.mock("./server-process", () => ({ buildAugmentedPath: () => "augmented-path" }));

const realPlatform = process.platform;
beforeEach(() => {
  h.launches = [];
  h.commands = [];
  Object.defineProperty(process, "platform", { value: "win32" });
});
afterEach(() => {
  killReconcileStepsSync();
  Object.defineProperty(process, "platform", { value: realPlatform });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the native-module rebuild on Windows", () => {
  it("starts npm through a shell, in the project, with no console window", async () => {
    const done = rebuildNativeModules("project-root");
    const { command, args, options, child } = h.launches[0];
    expect([command, ...args.slice(0, 2)]).toEqual(["npm", "rebuild", "better-sqlite3"]);
    expect(options).toMatchObject({ cwd: "project-root", shell: true, windowsHide: true });
    child.emit("exit", 0);
    await expect(done).resolves.toBeUndefined();
  });

  it("fails with the end of what npm said", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const done = rebuildNativeModules("project-root");
    h.launches[0].child.stderr.emit("data", Buffer.from("gyp ERR! find VS"));
    h.launches[0].child.emit("exit", 1);
    await expect(done).rejects.toThrow(/exited 1[^]*gyp ERR! find VS$/);
  });

  it("is stopped, with everything it started, when the app quits", () => {
    void rebuildNativeModules("project-root");
    killReconcileStepsSync();
    expect(h.commands).toEqual(["taskkill /PID 4242 /T /F"]);
  });

  it("is stopped and fails when it never finishes", async () => {
    vi.useFakeTimers();
    const failed = expect(rebuildNativeModules("project-root")).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(3_600_000);
    await failed;
    expect(h.commands).toEqual(["taskkill /PID 4242 /T /F"]);
  });
});
