// git that has run past its time limit is killed, and on Windows it can still
// deliver output it had already written. That output arrived after the hash
// was digested and threw "Digest already called" out of the stream, past every
// caller (2026-11-30). Here a fake git answers late.
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const children: FakeChild[] = [];
class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = null;
  kill = vi.fn();
}

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  },
}));

const { runGit } = await import("./git-exec.js");

describe("runGit after its time limit", () => {
  afterEach(() => { children.length = 0; });

  it("settles as timed out and ignores output the killed git delivers afterwards", async () => {
    const result = await runGit(process.cwd(), ["log"], { timeoutMs: 1 });
    expect(result.timedOut).toBe(true);
    const [child] = children;
    expect(child.kill).toHaveBeenCalled();
    expect(() => child.stdout.emit("data", Buffer.from("commit abc\n"))).not.toThrow();
    child.emit("close", 1);
    expect(result.stdout).toBe("");
  });
});
