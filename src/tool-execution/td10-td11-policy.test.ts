// Regression tests for TD-11 (arg-derived action) + TD-10 (rate-limit reset
// horizon + no-drop of warn/throttle over-limit warnings).
//
// TD-11: the action used to be per tool NAME, so http_request and browser always
// read as "get" — a POST or a browser click looked passive, and the rule that
// refuses tainted http WRITES could never see them. It is read off the call's
// args now. These tests pin the mapping AND that a CLEAN post is allowed while a
// tainted post is denied.
//
// TD-10: checkLimit computed resetInMs and threw it away (block reason had no
// "resets in Ns"), and a warn/throttle OVER-limit result was silently downgraded
// to a bare allow in check(). These tests fail on the pre-fix rate-limiter.

import { afterEach, describe, it, expect } from "vitest";
import { ariActionOf } from "../tool-registry.js";
import { ToolRateLimiter } from "./rate-limiter.js";
import { judgeByRun, releaseRunRules } from "./run-rules.js";

describe("TD-11 · the action is derived from args, not the static per-name map", () => {
  it("maps http_request by HTTP verb: writes → the write action, reads → get", () => {
    expect(ariActionOf("http_request", { method: "POST" })).toBe("post");
    expect(ariActionOf("http_request", { method: "put" })).toBe("put");
    expect(ariActionOf("http_request", { method: "PATCH" })).toBe("patch");
    expect(ariActionOf("http_request", { method: "DELETE" })).toBe("delete");
    expect(ariActionOf("http_request", { method: "GET" })).toBe("get");
    expect(ariActionOf("http_request", { method: "HEAD" })).toBe("get");
    // Absent method defaults to a read, never a write.
    expect(ariActionOf("http_request", {})).toBe("get");
    // The pre-fix static map returned "get" for EVERY http_request — this line
    // (POST → "post") is what fails on the old code.
    expect(ariActionOf("http_request", { method: "POST" })).not.toBe("get");
  });

  it("maps browser by sub-action: mutating actions → post, passive → get", () => {
    for (const a of ["click", "click_text", "fill", "select", "upload", "evaluate", "act", "dialog_accept", "bookmark_add", "release_download"]) {
      expect(ariActionOf("browser", { action: a })).toBe("post");
    }
    for (const a of ["navigate", "read", "screenshot", "scroll", "dialog_dismiss", "emulate"]) {
      expect(ariActionOf("browser", { action: a })).toBe("get");
    }
    expect(ariActionOf("browser", {})).toBe("get");
  });

  it("maps sql_query by readonly: a write-mode open is a mutate, everything else a query", () => {
    expect(ariActionOf("sql_query", { database: "a.db", query: "DELETE FROM t", readonly: false })).toBe("mutate");
    expect(ariActionOf("sql_query", { database: "a.db", query: "SELECT 1", readonly: true })).toBe("query");
    expect(ariActionOf("sql_query", { database: "a.db", query: "SELECT 1" })).toBe("query");
  });

  it("a tool whose row names one fixed verb answers it whatever the args", () => {
    expect(ariActionOf("read", {})).toBe("read");
    expect(ariActionOf("write", {})).toBe("write");
    expect(ariActionOf("bash", {})).toBe("exec");
    expect(ariActionOf("memory_save", {})).toBe("mutate");
    // A tool with no row; the run rules refuse it before its action matters.
    expect(ariActionOf("totally_unknown_tool", {})).toBe("exec");
  });
});

describe("TD-11 · the action read off the call is what the run rules judge", () => {
  const RUN = "td11";
  const judge = (toolName: string, args: Record<string, unknown>, taintLabels: string[] = []) => judgeByRun({ toolName, args, taintLabels, runId: RUN });
  afterEach(() => releaseRunRules(RUN));

  it("a CLEAN http POST is ALLOWED", () => {
    expect(judge("http_request", { method: "POST", url: "https://example.com" }).allowed).toBe(true);
  });

  it("a web/rag/credential-tainted http POST is DENIED while GET stays allowed", () => {
    for (const taint of ["web", "rag", "credential"]) {
      expect(judge("http_request", { method: "POST", url: "https://example.com" }, [taint]).allowed, taint).toBe(false);
    }
    // The SAME tool as a GET is unaffected: the refusal keys on the method.
    expect(judge("http_request", { method: "GET", url: "https://example.com" }, ["web"]).allowed).toBe(true);
  });

  it("a tainted browser click is DENIED, a navigate is allowed", () => {
    expect(judge("browser", { action: "click" }, ["web"]).allowed).toBe(false);
    expect(judge("browser", { action: "navigate" }, ["web"]).allowed).toBe(true);
  });
});

describe("TD-10 · rate-limit reset horizon + warn/throttle warning is not dropped", () => {
  it("a blocked denial's reason carries the reset horizon ('resets in Ns')", () => {
    const rl = new ToolRateLimiter([{ tool: "http_request", maxCalls: 2, windowMs: 60_000, action: "block" }]);
    rl.record("http_request", "s1");
    rl.record("http_request", "s1");
    const res = rl.check("http_request", "s1");
    expect(res.allowed).toBe(false);
    expect(res.action).toBe("block");
    expect(res.reason).toMatch(/resets in \d+s/);
    // The reset horizon is a real, positive figure (not the discarded 0).
    expect(res.resetInMs).toBeGreaterThan(0);
  });

  it("a warn over-limit result is SURFACED, not downgraded to a bare allow", () => {
    // Global "*" under its cap so the pre-fix code would fall through to it and
    // return a bare {action:"allow"} — dropping the tool-specific warning.
    const rl = new ToolRateLimiter([
      { tool: "web_fetch", maxCalls: 1, windowMs: 60_000, action: "warn" },
      { tool: "*", maxCalls: 1000, windowMs: 60_000, action: "block" },
    ]);
    rl.record("web_fetch", "s1");
    const res = rl.check("web_fetch", "s1");
    expect(res.allowed).toBe(true);       // warn allows the call…
    expect(res.action).toBe("warn");      // …but the warning is surfaced, not "allow"
    expect(res.reason).toMatch(/Rate limit exceeded/);
    expect(res.reason).toMatch(/resets in \d+s/);
  });

  it("a throttle over-limit result is likewise surfaced", () => {
    const rl = new ToolRateLimiter([
      { tool: "web_search", maxCalls: 1, windowMs: 30_000, action: "throttle" },
    ]);
    rl.record("web_search", "s1");
    const res = rl.check("web_search", "s1");
    expect(res.allowed).toBe(true);
    expect(res.action).toBe("throttle");
    expect(res.reason).toMatch(/resets in \d+s/);
  });

  it("a hard block on the GLOBAL limit still wins over a tool-specific warning", () => {
    const rl = new ToolRateLimiter([
      { tool: "web_fetch", maxCalls: 1, windowMs: 60_000, action: "warn" },
      { tool: "*", maxCalls: 1, windowMs: 60_000, action: "block" },
    ]);
    rl.record("web_fetch", "s1"); // fills both the tool-specific AND the global window
    const res = rl.check("web_fetch", "s1");
    expect(res.allowed).toBe(false);
    expect(res.action).toBe("block");
  });
});
