import { describe, it, expect } from "vitest";
import { createKnownResultState, noteKnownResultRepeats } from "./known-result-repeat.js";

const none = () => false;
const call = (name: string, args: unknown) => ({ name, arguments: JSON.stringify(args) });
const ok = (content: string) => ({ content, status: "ok" });

describe("noteKnownResultRepeats", () => {
  it("names a read-only call repeated with other work in between (ice-spill read_console, steps 11 and 29)", () => {
    const s = createKnownResultState();
    const console = call("browser", { action: "read_console" });
    const refusal = ok("Console capture is not supported on the external-Chrome backend. No console output was read.");
    expect(noteKnownResultRepeats(s, [console], [refusal], 11, none)).toBeNull();
    expect(noteKnownResultRepeats(s, [call("browser", { action: "navigate", url: "http://x" })], [ok("page")], 12, none)).toBeNull();
    const msg = noteKnownResultRepeats(s, [console], [refusal], 29, none);
    expect(msg).toContain("REPEATED CALL");
    expect(msg).toContain('browser {"action":"read_console"} (same result as step 12)');
    expect(msg).toContain("refusal or an error");
  });

  it("stays quiet when the repeated call's result changed (a poll that moves)", () => {
    const s = createKnownResultState();
    const c = call("bash", { command: "npm test" });
    expect(noteKnownResultRepeats(s, [c], [ok("2 failed")], 1, none)).toBeNull();
    expect(noteKnownResultRepeats(s, [c], [ok("1 failed")], 3, none)).toBeNull();
    expect(noteKnownResultRepeats(s, [c], [ok("0 failed")], 5, none)).toBeNull();
  });

  it("ignores volatile spans, so a timing change is still the same result", () => {
    const s = createKnownResultState();
    const c = call("bash", { command: "tsc --noEmit" });
    noteKnownResultRepeats(s, [c], [ok("[ok, exit_code=0, duration_ms=911]")], 1, none);
    expect(noteKnownResultRepeats(s, [c], [ok("[ok, exit_code=0, duration_ms=1503]")], 4, none)).not.toBeNull();
  });

  it("names each key once, then leaves it to the other guards", () => {
    const s = createKnownResultState();
    const c = call("read", { path: "/a.ts" });
    noteKnownResultRepeats(s, [c], [ok("x")], 1, none);
    expect(noteKnownResultRepeats(s, [c], [ok("x")], 2, none)).not.toBeNull();
    expect(noteKnownResultRepeats(s, [c], [ok("x")], 3, none)).toBeNull();
  });

  it("does not count two identical calls inside one turn as a repeat", () => {
    const s = createKnownResultState();
    const c = call("read", { path: "/a.ts" });
    expect(noteKnownResultRepeats(s, [c, c], [ok("x"), ok("x")], 1, none)).toBeNull();
  });

  it("a failure and a success of the same call are different results", () => {
    const s = createKnownResultState();
    const c = call("browser", { action: "screenshot" });
    noteKnownResultRepeats(s, [c], [{ content: "same", status: "error" }], 1, none);
    expect(noteKnownResultRepeats(s, [c], [ok("same")], 2, none)).toBeNull();
  });

  it("skips the calls the caller excludes", () => {
    const s = createKnownResultState();
    const c = call("write", { path: "/a", content: "x" });
    const skipWrites = (x: { name: string }) => x.name === "write";
    noteKnownResultRepeats(s, [c], [ok("ok")], 1, skipWrites);
    expect(noteKnownResultRepeats(s, [c], [ok("ok")], 2, skipWrites)).toBeNull();
  });
});
