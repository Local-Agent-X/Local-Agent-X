// A hook event is a contract between the code that fires it and the user's
// hooks.json. An event the table declares but nothing fires is a hook that
// loads and never runs; an event fired but not declared is one hooks.json
// refuses. This scan reads every getHookEngine().fire / fireDetached call in
// src and holds HOOK_EVENTS to them in both directions, and checks each row's
// declared payload against what the engine actually sends.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import fg from "fast-glob";
import { HOOK_EVENTS, type HookEvent, type HookEventContext } from "./hook-types.js";
import { hookCommandEnv, hookHttpBody } from "./hook-engine.js";

interface FireSite { event: string; file: string; method: "fire" | "fireDetached" }

/** The text of the `{ ... }` argument that opens at `start`. */
function objectArg(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

const literals = (expr: string): string[] => [...expr.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

/** The event names an `event:` expression can take: string literals inline,
 *  or those of the `const` it names in the same file. */
function eventsOf(expr: string, text: string): string[] {
  const inline = literals(expr);
  if (inline.length > 0 || !/^\w+$/.test(expr)) return inline;
  const decl = new RegExp(`\\b(?:const|let)\\s+${expr}\\b[^=]*=\\s*([^;]+);`).exec(text);
  return decl ? literals(decl[1]) : [];
}

function scan(): { sites: FireSite[]; unresolved: string[] } {
  const sites: FireSite[] = [];
  const unresolved: string[] = [];
  const files = fg.sync(["src/**/*.ts"], { ignore: ["**/*.test.ts", "**/*.test-helper.ts", "**/vendor/**", "src/hooks/**"] });
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (!text.includes("getHookEngine(")) continue;
    for (const m of text.matchAll(/\.(fire|fireDetached)\(\s*\{/g)) {
      const arg = objectArg(text, m.index! + m[0].length - 1);
      const expr = /\bevent:\s*([^,\n}]+)/.exec(arg)?.[1].trim() ?? "";
      const events = eventsOf(expr, text);
      if (events.length === 0) unresolved.push(`${file}: event ${JSON.stringify(expr)}`);
      for (const event of events) sites.push({ event, file, method: m[1] as FireSite["method"] });
    }
  }
  return { sites, unresolved };
}

describe("every hook event has exactly one fire site, and every fired event is declared", () => {
  const { sites, unresolved } = scan();
  const declared = Object.keys(HOOK_EVENTS) as HookEvent[];

  it("the scan reads every fire call (an event it cannot name is a failure, not a skip)", () => {
    expect(unresolved, "fire the event with a string literal, or a const of literals in the same file").toEqual([]);
    expect(sites.length).toBeGreaterThanOrEqual(declared.length);
  });

  it("each declared event is fired from exactly one place: the row's fireSite", () => {
    for (const event of declared) {
      const at = sites.filter((s) => s.event === event).map((s) => s.file);
      expect(at, `${event} fire sites`).toEqual([HOOK_EVENTS[event].fireSite]);
    }
  });

  it("every event the code fires is declared", () => {
    const unknown = sites.filter((s) => !(declared as string[]).includes(s.event));
    expect(unknown, "add a HOOK_EVENTS row (hook-types.ts) for it").toEqual([]);
  });

  it("a policy event is awaited (fire), an observer is detached (fireDetached)", () => {
    for (const s of sites.filter((x) => (declared as string[]).includes(x.event))) {
      const kind = HOOK_EVENTS[s.event as HookEvent].kind;
      expect(s.method, `${s.event} in ${s.file}`).toBe(kind === "policy" ? "fire" : "fireDetached");
    }
  });
});

describe("HOOK_EVENTS rows", () => {
  it("only a policy event can rewrite; today that is PreToolUse alone", () => {
    const rewriters = Object.entries(HOOK_EVENTS).filter(([, row]) => row.canRewrite);
    expect(rewriters.map(([e]) => e)).toEqual(["PreToolUse"]);
    for (const [, row] of rewriters) expect(row.kind).toBe("policy");
  });

  // The context each fire site builds (enforce-policy.ts, audit-tool-call.ts,
  // state-machine.ts). Typed by HookEvent, so a new row needs its fixture.
  const fired: Record<HookEvent, HookEventContext> = {
    PreToolUse: { event: "PreToolUse", toolName: "write", toolArgs: { path: "a" }, sessionId: "s1", callContext: "local" },
    PostToolUse: { event: "PostToolUse", toolName: "write", toolArgs: { path: "a" }, toolResult: "ok", sessionId: "s1", callContext: "local" },
    PostToolUseFailure: { event: "PostToolUseFailure", toolName: "write", toolArgs: { path: "a" }, toolError: "boom", sessionId: "s1", callContext: "local" },
    Stop: { event: "Stop", opId: "op-1", opStatus: "succeeded", sessionId: "s1" },
  };

  it("each row's declared payload is exactly what the engine sends a command hook and an http hook", () => {
    for (const event of Object.keys(HOOK_EVENTS) as HookEvent[]) {
      const env = Object.entries(hookCommandEnv(fired[event])).filter(([, v]) => v !== "").map(([k]) => k);
      const body = Object.entries(hookHttpBody(fired[event])).filter(([, v]) => v !== undefined).map(([k]) => k);
      expect(env.sort(), `${event} command env`).toEqual([...HOOK_EVENTS[event].payload.command].sort());
      expect(body.sort(), `${event} http body`).toEqual([...HOOK_EVENTS[event].payload.http].sort());
    }
  });

  it("an http hook never receives the raw tool args", () => {
    for (const row of Object.values(HOOK_EVENTS)) expect(row.payload.http).not.toContain("toolArgs");
  });
});
