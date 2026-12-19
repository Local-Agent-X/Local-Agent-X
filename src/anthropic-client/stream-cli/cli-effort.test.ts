import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ args: [] as string[][] }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (_cmd: string, args: string[]) => {
      spawned.args.push(args);
      const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write: () => true, end: () => {} };
      proc.kill = () => true;
      return proc;
    },
  };
});

const { cliEffortArgs, helpListsEffort, setCliTakesEffortForTest } = await import("./cli-effort.js");
const { spawnWarmProcess } = await import("../warm-pool/spawn.js");
const { keyStr } = await import("../warm-pool/types.js");

afterEach(() => {
  setCliTakesEffortForTest(null);
  spawned.args.length = 0;
});

describe("the CLI path carries the turn's effort", () => {
  it("reads --effort from a CLI's help, and not from another flag", () => {
    expect(helpListsEffort("  --effort <level>   Effort level for the current session")).toBe(true);
    expect(helpListsEffort("  --model <model>\n  --forward-subagent-text")).toBe(false);
    expect(helpListsEffort("  --effort-mode <x>")).toBe(false);
  });

  it("passes the effort to a CLI that takes it", async () => {
    setCliTakesEffortForTest(true);
    expect(await cliEffortArgs("low")).toEqual(["--effort", "low"]);
    expect(await cliEffortArgs(undefined)).toEqual([]);
  });

  it("passes nothing to a CLI that does not, so an older CLI still runs every turn", async () => {
    setCliTakesEffortForTest(false);
    expect(await cliEffortArgs("low")).toEqual([]);
  });

  it("starts a warm process at its key's effort, and a turn at another effort gets another process", () => {
    const base = { model: "claude-opus-5-5", permissionMode: "bypassPermissions" as const };
    expect(keyStr({ ...base, effort: "low" })).not.toBe(keyStr({ ...base, effort: "medium" }));
    expect(keyStr({ ...base, effort: "low" })).not.toBe(keyStr(base));

    spawnWarmProcess({ ...base, effort: "low" }, { onExit: () => {} });
    spawnWarmProcess(base, { onExit: () => {} });
    const [low, plain] = spawned.args;
    expect(low.slice(low.indexOf("--effort"), low.indexOf("--effort") + 2)).toEqual(["--effort", "low"]);
    expect(plain).not.toContain("--effort");
  });
});
