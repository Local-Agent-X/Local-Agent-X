// Signing out of Claude: a process kept ready holds the sign-in it started with, so none may take
// another prompt. One that is answering finishes first.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => [] as object[]);
const killed = vi.hoisted(() => [] as unknown[]);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawn: () => {
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: vi.fn(), end: vi.fn() }, pid: 4242 });
    spawned.push(proc);
    return proc;
  },
}));
vi.mock("../../process-tree-kill.js", () => ({ killProcessTree: (proc: unknown) => { killed.push(proc); } }));
vi.mock("../cli-path.js", async (importOriginal) => ({ ...(await importOriginal<object>()), npmAugmentedEnv: () => ({}) }));

import { acquire, release, retireWarmPool, shutdownWarmPool, warmPoolSnapshot } from "./pool.js";

const KEY = { model: "claude-test", permissionMode: "plan" as const };

beforeEach(() => { shutdownWarmPool(); spawned.length = 0; killed.length = 0; });
afterEach(() => shutdownWarmPool());

it("ends the idle ones at once and a busy one once it is done; the next prompt starts a new one", async () => {
  const idle = await acquire(KEY);
  const busy = await acquire(KEY);
  release(idle);
  retireWarmPool();
  expect(killed).toEqual([idle.proc]);
  const next = await acquire(KEY);
  expect([idle, busy]).not.toContain(next);
  release(busy);
  expect(killed).toEqual([idle.proc, busy.proc]);
  release(next);
  expect(await acquire(KEY)).toBe(next);
  expect(warmPoolSnapshot()).toMatchObject([{ idle: 0, busy: 1 }]);
});
