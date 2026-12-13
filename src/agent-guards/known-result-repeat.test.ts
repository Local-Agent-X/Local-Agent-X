import { describe, it, expect } from "vitest";
import { createKnownResultState, isStatusPoll, isWaitingShell, MAX_MESSAGES, noteKnownResultRepeats, REPEAT_ADVICE, resultSignature } from "./known-result-repeat.js";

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
    expect(msg).toContain("The result is a refusal or an error");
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

  // Reviewer probe: a process still running answers the same way every time.
  it("never names a status poll (process_status running, no output yet)", () => {
    const s = createKnownResultState();
    const c = call("process_status", { session_id: "p1" });
    const running = ok("[running=true, exit_code=null, total_bytes=0]\n(no output yet)");
    expect(noteKnownResultRepeats(s, [c], [running], 1, none)).toBeNull();
    expect(noteKnownResultRepeats(s, [c], [running], 2, none)).toBeNull();
    expect(noteKnownResultRepeats(s, [c], [running], 3, none)).toBeNull();
    for (const name of ["op_wait", "op_status", "agent_status", "process_list"]) {
      const p = call(name, { id: "x" });
      noteKnownResultRepeats(s, [p], [ok("still running")], 1, none);
      expect(noteKnownResultRepeats(s, [p], [ok("still running")], 2, none), name).toBeNull();
    }
    expect(isStatusPoll("process_status")).toBe(true);
    expect(isStatusPoll("read")).toBe(false);
    expect(isStatusPoll("browser")).toBe(false);
  });

  // Reviewer probe: waiting for a dev server, the health check fails the same way twice.
  it("never names a shell command that is waiting on a server or process", () => {
    const s = createKnownResultState();
    const refused = { content: "curl: (7) Failed to connect to localhost port 3000: Connection refused", status: "error" };
    const c = call("bash", { command: "curl -s localhost:3000/health" });
    expect(noteKnownResultRepeats(s, [c], [refused], 1, none)).toBeNull();
    expect(noteKnownResultRepeats(s, [c], [refused], 3, none)).toBeNull();
    for (const command of [
      "sleep 5 && curl http://127.0.0.1:8080/",
      "until curl -sf localhost:5173; do sleep 1; done",
      "tail -f server.log",
      "ps aux | grep vite",
      "netstat -ano | findstr 3000",
    ]) expect(isWaitingShell(command), command).toBe(true);
    for (const command of ["npx tsc --noEmit", "npm test 2>&1 | tail -20", "curl https://example.com/api"]) {
      expect(isWaitingShell(command), command).toBe(false);
    }
  });

  // The guard cannot know why a call was repeated, so its advice never depends
  // on what kind of call it was. Each case below is a reason to repeat that a
  // kind-specific message got wrong (reviewer, 2026-12-12) or that the waiting
  // list does not cover: all of them get the one message, true for every reason.
  it("gives the same advice whatever the call, its status, or the reason it was repeated", () => {
    const repeats: Array<[string, { name: string; arguments: string }, { content: string; status: string }]> = [
      ["a check re-run with nothing changed", call("bash", { command: "npx tsc --noEmit" }),
        { content: "src/a.ts(3,1): error TS2304: Cannot find name 'x'.", status: "error" }],
      ["waiting on a deploy with web_fetch", call("web_fetch", { url: "https://app.example.com/version" }),
        { content: "HTTP 502 Bad Gateway", status: "error" }],
      ["a refusal from the browser", call("browser", { action: "read_console" }),
        ok("Console capture is not supported on the external-Chrome backend.")],
      ["a waiting command the list does not name", call("bash", { command: "gh run watch 123 --exit-status" }),
        ok("Run CI (123) in progress")],
      ["a status where only a clock moved", call("bash", { command: "./deploy-status.sh" }),
        ok("deploying, elapsed 1.50s")],
      ["a file read again", call("read", { path: "/a.ts" }), ok("export const a = 1;")],
    ];
    for (const [why, c, result] of repeats) {
      const s = createKnownResultState();
      noteKnownResultRepeats(s, [c], [result], 1, none);
      const later = why === "a status where only a clock moved" ? { ...result, content: "deploying, elapsed 9.75s" } : result;
      const msg = noteKnownResultRepeats(s, [c], [later], 4, none);
      expect(msg, why).not.toBeNull();
      expect(msg!.endsWith(`\n${REPEAT_ADVICE}`), why).toBe(true);
      expect(msg, why).not.toMatch(/cannot work|will not work|won't work|unworkable/i);
    }
  });

  // Reviewer probe: the old signature folded [12] and [11], and any two 64+ char runs.
  it("a changed count or a changed long run is a different result", () => {
    const s = createKnownResultState();
    const c = call("bash", { command: "npm test" });
    noteKnownResultRepeats(s, [c], [ok("Tests: [12] failed, [40] passed")], 1, none);
    expect(noteKnownResultRepeats(s, [c], [ok("Tests: [11] failed, [41] passed")], 2, none)).toBeNull();
    const r = call("read", { path: "/a.txt" });
    noteKnownResultRepeats(s, [r], [ok("A".repeat(70))], 1, none);
    expect(noteKnownResultRepeats(s, [r], [ok("B".repeat(70))], 2, none)).toBeNull();
    expect(resultSignature("x".repeat(70))).not.toBe(resultSignature("y".repeat(70)));
    expect(resultSignature("Tests: [12] failed")).not.toBe(resultSignature("Tests: [11] failed"));
  });

  it("strips only timings and IDs", () => {
    expect(resultSignature("done in 52ms at 2026-12-11T10:00:01.123Z req 1b4e28ba-2fa1-11d2-883f-0016d3cca427"))
      .toBe(resultSignature("done in 911ms at 2026-12-11T10:04:07.900Z req 6fa459ea-ee8a-3ca4-894e-db77e160355e"));
    expect(resultSignature("Duration 1.84s (14:02:11)")).toBe(resultSignature("Duration 2.10s (14:05:43)"));
    expect(resultSignature("3 files changed")).not.toBe(resultSignature("4 files changed"));
    expect(resultSignature("same", "error")).not.toBe(resultSignature("same", "ok"));
  });

  it("speaks at most MAX_MESSAGES times per op", () => {
    const s = createKnownResultState();
    const spoken: Array<string | null> = [];
    for (let k = 0; k < MAX_MESSAGES + 2; k++) {
      const c = call("read", { path: `/f${k}.ts` });
      noteKnownResultRepeats(s, [c], [ok("x")], 2 * k, none);
      spoken.push(noteKnownResultRepeats(s, [c], [ok("x")], 2 * k + 1, none));
    }
    expect(spoken.filter(Boolean)).toHaveLength(MAX_MESSAGES);
  });

  it("skips the calls the caller excludes", () => {
    const s = createKnownResultState();
    const c = call("write", { path: "/a", content: "x" });
    const skipWrites = (x: { name: string }) => x.name === "write";
    noteKnownResultRepeats(s, [c], [ok("ok")], 1, skipWrites);
    expect(noteKnownResultRepeats(s, [c], [ok("ok")], 2, skipWrites)).toBeNull();
  });
});
