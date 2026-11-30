import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHooksConfig, parseHooksConfig } from "./hook-config.js";
import { HOOK_EVENTS, type HookDefinition } from "./hook-types.js";

describe("parseHooksConfig — valid hooks load exactly as written", () => {
  it("round-trips one hook of every event and both types, every optional field set", () => {
    const hooks: HookDefinition[] = [
      { event: "PreToolUse", name: "guard", type: "command", command: "node guard.js", toolFilter: "write", timeout: 5, async: false },
      { event: "PostToolUse", type: "http", url: "http://localhost:9000/hook", async: true },
      { event: "PostToolUseFailure", type: "command", command: "echo failed", timeout: 0.5 },
      { event: "Stop", type: "http", url: "http://127.0.0.1:9000/stop" },
    ];
    const parsed = parseHooksConfig(JSON.parse(JSON.stringify({ hooks })));
    expect(parsed).toEqual({ hooks, dropped: [], warnings: [] });
  });

  it("covers every declared event (a new row must be loadable)", () => {
    const hooks = Object.keys(HOOK_EVENTS).map((event) => ({ event, type: "command", command: "x" }));
    expect(parseHooksConfig({ hooks }).hooks).toHaveLength(Object.keys(HOOK_EVENTS).length);
  });

  it("an empty hooks array is valid", () => {
    expect(parseHooksConfig({ hooks: [] })).toEqual({ hooks: [], dropped: [], warnings: [] });
  });
});

describe("parseHooksConfig — a hook that runs today is never dropped", () => {
  const loads = (entry: Record<string, unknown>): { hook: HookDefinition; warnings: string[] } => {
    const parsed = parseHooksConfig({ hooks: [entry] });
    expect(parsed.dropped).toEqual([]);
    expect(parsed.hooks).toHaveLength(1);
    return { hook: parsed.hooks[0], warnings: parsed.warnings.map((w) => w.reason) };
  };
  const base = { event: "PreToolUse", name: "g", type: "command", command: "x" };

  it("timeout 0 loads as written (no timeout for a command hook), without a warning", () => {
    expect(loads({ ...base, timeout: 0 })).toEqual({ hook: { ...base, timeout: 0 }, warnings: [] });
  });

  it("a null optional field is absent, without a warning", () => {
    expect(loads({ ...base, name: null, toolFilter: null, timeout: null, async: null, url: null }))
      .toEqual({ hook: { event: "PreToolUse", type: "command", command: "x" }, warnings: [] });
  });

  it("an unknown field is warned about and ignored; the hook loads as the engine read it", () => {
    const { hook, warnings } = loads({ ...base, toolfilter: "write", description: "lint on save" });
    expect(hook).toEqual(base);
    expect(warnings).toEqual(['hook 0 ("g"): unknown field "toolfilter" ignored', 'hook 0 ("g"): unknown field "description" ignored']);
  });

  it("odd shapes the engine still ran are read as before, with a warning", () => {
    expect(loads({ ...base, timeout: "30" }).hook.timeout).toBe(30);
    expect(loads({ ...base, async: "yes" }).hook.async).toBe(true);
    const named = loads({ event: "Stop", type: "command", command: "x", name: 7 });
    expect(named.hook).toEqual({ event: "Stop", type: "command", command: "x" });
    expect(named.warnings[0]).toMatch(/name is not a string/);
    expect(loads({ ...base, toolFilter: false }).hook.toolFilter, "a falsy filter never filtered").toBeUndefined();
    expect(loads({ event: "Stop", type: "command", command: "x", toolFilter: 3 }).warnings[0], "Stop carries no tool name").toMatch(/toolFilter is not used by Stop/);
    expect(loads({ ...base, url: 5 }).hook, "a command hook never read url").toEqual(base);
    expect(loads({ ...base, command: "  " }).hook.command, "a blank command still ran").toBe("  ");
  });

  it("a fractional timeout loads (the engine rounds it to whole ms)", () => {
    expect(loads({ ...base, timeout: 1.1 }).hook.timeout).toBe(1.1);
  });
});

describe("parseHooksConfig — only entries that could never have run are dropped, with a reason", () => {
  const reasonFor = (entry: unknown): string => {
    const parsed = parseHooksConfig({ hooks: [entry] });
    expect(parsed.hooks).toEqual([]);
    expect(parsed.dropped).toHaveLength(1);
    return parsed.dropped[0].reason;
  };

  it("an event the engine never fires", () => {
    expect(reasonFor({ event: "SessionStart", type: "command", command: "x" })).toMatch(/event is not a hook event \("SessionStart"\)/);
    expect(reasonFor({ event: "pretooluse", type: "command", command: "x" })).toMatch(/not a hook event/);
    expect(reasonFor({ type: "command", command: "x" })).toMatch(/not a hook event/);
    expect(reasonFor({ event: null, type: "command", command: "x" })).toMatch(/not a hook event/);
  });

  it("an inherited object key is not an event", () => {
    expect(reasonFor({ event: "toString", type: "command", command: "x" })).toMatch(/not a hook event/);
  });

  it("an unknown type", () => {
    expect(reasonFor({ event: "Stop", type: "shell", command: "x" })).toMatch(/type must be one of command, http/);
  });

  it("the type's own field missing, null, empty or not a string", () => {
    expect(reasonFor({ event: "Stop", name: "s", type: "command" })).toBe('hook 0 ("s") dropped: command hooks need "command" (a non-empty string)');
    expect(reasonFor({ event: "Stop", type: "command", command: null })).toMatch(/command hooks need "command"/);
    expect(reasonFor({ event: "Stop", type: "http" })).toMatch(/http hooks need "url"/);
    expect(reasonFor({ event: "Stop", type: "command", command: "" })).toMatch(/command hooks need "command"/);
    expect(reasonFor({ event: "Stop", type: "http", url: 9000 })).toMatch(/http hooks need "url"/);
  });

  it("a timeout the runtime refused to start with", () => {
    expect(reasonFor({ event: "Stop", type: "command", command: "x", timeout: -1 })).toMatch(/timeout must be a number of seconds, 0 or more/);
    expect(reasonFor({ event: "Stop", type: "command", command: "x", timeout: "soon" })).toMatch(/could never start/);
  });

  it("a non-string tool filter on an event that names a tool (it matched nothing)", () => {
    expect(reasonFor({ event: "PostToolUse", type: "command", command: "x", toolFilter: ["write"] })).toMatch(/could never fire/);
  });

  it("an entry that is not an object", () => {
    expect(reasonFor("echo hi")).toMatch(/is not an object/);
    expect(reasonFor(["Stop"])).toMatch(/is not an object/);
    expect(reasonFor(null)).toMatch(/is not an object/);
  });

  it("a bad entry is dropped, the good ones around it still load", () => {
    const good = { event: "Stop", type: "command", command: "ok" };
    const parsed = parseHooksConfig({ hooks: [good, { event: "Nope", type: "command", command: "x" }, good] });
    expect(parsed.hooks).toEqual([good, good]);
    expect(parsed.dropped.map((r) => r.index)).toEqual([1]);
  });

  it("a config with no hooks array loads nothing; an unknown top-level key is warned about and ignored", () => {
    expect(parseHooksConfig([]).hooks).toEqual([]);
    expect(parseHooksConfig(null).hooks).toEqual([]);
    expect(parseHooksConfig({ hooks: {} }).hooks).toEqual([]);
    const parsed = parseHooksConfig({ hooks: [{ event: "Stop", type: "command", command: "x" }], version: 2 });
    expect(parsed.hooks).toHaveLength(1);
    expect(parsed.warnings).toEqual([{ index: -1, reason: 'unknown top-level field "version" ignored' }]);
  });
});

describe("loadHooksConfig — the file on disk", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
  const fileWith = (text: string): string => {
    dir = mkdtempSync(join(tmpdir(), "lax-hooks-"));
    const path = join(dir, "hooks.json");
    writeFileSync(path, text);
    return path;
  };

  it("no file, no hooks", () => {
    expect(loadHooksConfig(join(tmpdir(), "lax-no-such-dir", "hooks.json"))).toEqual([]);
  });

  it("invalid JSON loads no hooks", () => {
    expect(loadHooksConfig(fileWith("{ hooks: ["))).toEqual([]);
  });

  it("valid hooks load, ones that could never run are dropped", () => {
    const path = fileWith(JSON.stringify({ hooks: [{ event: "PostToolUse", type: "command", command: "npm test", toolFilter: "write" }, { event: "Bogus", type: "command", command: "x" }] }));
    expect(loadHooksConfig(path)).toEqual([{ event: "PostToolUse", type: "command", command: "npm test", toolFilter: "write" }]);
  });
});
