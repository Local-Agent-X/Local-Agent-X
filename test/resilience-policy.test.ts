import { describe, it, expect } from "vitest";
import type { ToolDefinition, ToolEffect } from "../src/types.js";
import {
  classify,
  isRetryable,
  isRetryableTool,
  backoffMs,
  CIRCUIT_FAILURE_THRESHOLD,
  CIRCUIT_COOLDOWN_MS,
} from "../src/resilience-policy.js";

function tool(effect?: ToolEffect | ToolDefinition["effect"]): ToolDefinition {
  return {
    name: "test_tool",
    description: "test",
    parameters: {},
    effect,
    async execute() { return { content: "ok" }; },
  };
}

describe("classify", () => {
  it("flags rate limits", () => {
    expect(classify(new Error("Rate limit exceeded"))).toBe("rateLimit");
    expect(classify("HTTP 429 Too Many Requests")).toBe("rateLimit");
    expect(classify({ status: 429 })).toBe("rateLimit");
  });

  // A quota wall that says nothing about when it lifts is an account out of
  // money, not a limit a wait clears; with a reset it stays a rate limit.
  it("flags billing", () => {
    expect(classify(new Error("insufficient_quota: please upgrade"))).toBe("billing");
    expect(classify(Object.assign(new Error("insufficient_quota: please upgrade"), { retryAfterMs: 30_000 }))).toBe("rateLimit");
    expect(classify({ status: 402 })).toBe("billing");
    expect(isRetryable(new Error("insufficient_quota: please upgrade"))).toBe(false);
  });

  it("flags a model that does not exist", () => {
    // A bare 404 is read by wording here (a tool's fetched page); a
    // provider's is a missing model in classifyProviderError.
    expect(classify({ status: 404 })).toBe("unknown");
    expect(classify(new Error("model 'llama9' not found, try pulling it first"))).toBe("modelNotFound");
    expect(classify(new Error("model_not_found"))).toBe("modelNotFound");
  });

  it("flags auth", () => {
    expect(classify("401 Unauthorized")).toBe("auth");
    expect(classify(new Error("Invalid API key provided"))).toBe("auth");
    expect(classify(new Error("token expired"))).toBe("auth");
    expect(classify({ status: 403 })).toBe("auth");
  });

  it("flags content filters", () => {
    expect(classify(new Error("Response blocked by content_filter"))).toBe("contentFilter");
    expect(classify("triggered content moderation")).toBe("contentFilter");
    expect(classify(new Error("safety filter activated"))).toBe("contentFilter");
  });

  it("flags timeouts", () => {
    expect(classify(new Error("connect ETIMEDOUT 1.2.3.4:443"))).toBe("timeout");
    expect(classify("The operation was aborted due to timeout")).toBe("timeout");
    expect(classify({ status: 504 })).toBe("timeout");
  });

  it("flags network errors", () => {
    expect(classify(new Error("read ECONNRESET"))).toBe("network");
    expect(classify("socket hang up")).toBe("network");
    expect(classify(new Error("fetch failed"))).toBe("network");
    // Node's fetch when the connection drops mid-body.
    expect(classify(new TypeError("terminated"))).toBe("network");
    expect(classify("Anthropic error: terminated")).toBe("network");
    expect(classify("SocketError: other side closed")).toBe("network");
    // A tool's own words about a process are not a dropped connection.
    expect(classify("bash: the process was terminated")).not.toBe("network");
    expect(classify("terminated the stale dev server on port 5173")).not.toBe("network");
  });

  it("flags overload / 5xx", () => {
    expect(classify("503 Service Unavailable")).toBe("overload");
    expect(classify(new Error("Anthropic API overloaded, please try again"))).toBe("overload");
    expect(classify("502 Bad Gateway")).toBe("overload");
    expect(classify({ status: 500 })).toBe("overload");
  });

  // Both major providers ship overflow as HTTP 400, and an older pattern
  // matched neither real message shape: the overflow read as a bad request and
  // the op died instead of compacting and resending.
  it("flags context overflow from the providers' real messages", () => {
    expect(classify(Object.assign(new Error("prompt is too long: 214315 tokens > 200000 maximum"), { status: 400 }))).toBe("contextOverflow");
    expect(classify(Object.assign(
      new Error("This model's maximum context length is 128000 tokens. However, your messages resulted in 131201 tokens."),
      { status: 400 },
    ))).toBe("contextOverflow");
    expect(classify(Object.assign(new Error("Request Entity Too Large"), { status: 413 }))).toBe("contextOverflow");
  });

  it("a plain bad request is not an overflow, and an overflow is not retried as sent", () => {
    expect(classify(Object.assign(new Error("bad request: invalid tool schema"), { status: 400 }))).not.toBe("contextOverflow");
    expect(isRetryable(new Error("prompt is too long: 214315 tokens > 200000 maximum"))).toBe(false);
  });

  it("returns unknown for caller-fault / unrecognized errors", () => {
    expect(classify(new Error("400 Bad Request: missing field"))).toBe("unknown");
    expect(classify("")).toBe("unknown");
    expect(classify(null)).toBe("unknown");
    expect(classify(undefined)).toBe("unknown");
    expect(classify(new Error("nonsense"))).toBe("unknown");
  });

  // The message is often a tool's text. A path with "network" in it, a line
  // number that contains 429, a file called dns.txt: none is a transient error,
  // and classifying them as one retried an idempotent tool with backoff
  // (runtime-coupling audit 2026-10-15, #15).
  it("does not read a path, a line number or a filename as a transient failure", () => {
    expect(classify(new Error("File not found: src/network/config.ts"))).not.toBe("network");
    expect(isRetryable(new Error("File not found: src/network/config.ts"), { tool: tool({ class: "read-only" }) })).toBe(false);
    expect(classify(new Error("Syntax error at line 4291"))).not.toBe("rateLimit");
    expect(classify(new Error("No such file: dns.txt"))).not.toBe("network");
    expect(classify(new Error("Hit a timeout_handler reference in the code"))).not.toBe("timeout");
    expect(classify(new Error("The gateway module exports nothing"))).not.toBe("overload");
  });

  it("a status code decides before any wording does", () => {
    expect(classify(Object.assign(new Error("the model said something about a timeout"), { status: 429 }))).toBe("rateLimit");
    expect(classify(Object.assign(new Error("rate limit text in a 401 body"), { status: 401 }))).toBe("auth");
  });
});

describe("isRetryableTool", () => {
  it("allows read-only and idempotent effects", () => {
    expect(isRetryableTool(tool({ class: "read-only" }))).toBe(true);
    expect(isRetryableTool(tool({ class: "idempotent-mutation" }))).toBe(true);
  });

  it("requires a stable key for keyed mutations", () => {
    expect(isRetryableTool(tool({ class: "keyed-mutation", operationKey: "op-123" }))).toBe(true);
    expect(isRetryableTool(tool({ class: "keyed-mutation" }))).toBe(false);
    expect(isRetryableTool(tool({ class: "keyed-mutation", operationKey: "  " }))).toBe(false);
  });

  it("blocks non-idempotent and unknown tools", () => {
    expect(isRetryableTool(tool({ class: "non-idempotent" }))).toBe(false);
    expect(isRetryableTool(tool())).toBe(false);
    expect(isRetryableTool(undefined)).toBe(false);
  });
});

describe("isRetryable", () => {
  it("retries transient categories", () => {
    expect(isRetryable(new Error("ECONNRESET"))).toBe(true);
    expect(isRetryable(new Error("rate limit"))).toBe(true);
    expect(isRetryable(new Error("503 overloaded"))).toBe(true);
    expect(isRetryable(new Error("ETIMEDOUT"))).toBe(true);
  });

  it("does not retry caller-fault categories", () => {
    expect(isRetryable(new Error("401 Unauthorized"))).toBe(false);
    expect(isRetryable(new Error("blocked by content_filter"))).toBe(false);
    expect(isRetryable(new Error("400 Bad Request"))).toBe(false);
  });

  it("gates on explicit tool effect metadata", () => {
    const transient = new Error("ECONNRESET");
    expect(isRetryable(transient, { tool: tool({ class: "read-only" }) })).toBe(true);
    expect(isRetryable(transient, { tool: tool({ class: "non-idempotent" }) })).toBe(false);
  });

  it("preserves the live transient set run-sandboxed relied on", () => {
    for (const msg of ["timeout", "timed out", "ETIMEDOUT", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "rate limit", "HTTP 429", "503", "504", "network error", "NetworkError when attempting to fetch resource"]) {
      expect(isRetryable(new Error(msg), { tool: tool({ class: "read-only" }) }), msg).toBe(true);
    }
  });
});

describe("backoffMs", () => {
  it("grows exponentially and stays within the cap", () => {
    expect(backoffMs(1)).toBeGreaterThanOrEqual(1000);
    expect(backoffMs(1)).toBeLessThanOrEqual(8_000);
    expect(backoffMs(10)).toBeLessThanOrEqual(8_000);
  });

  it("gives rate-limit / overload a higher ceiling", () => {
    expect(backoffMs(10, "rateLimit")).toBeGreaterThan(8_000);
    expect(backoffMs(10, "overload")).toBeLessThanOrEqual(16_000);
  });
});

describe("circuit thresholds", () => {
  it("exposes the breaker defaults", () => {
    expect(CIRCUIT_FAILURE_THRESHOLD).toBe(4);
    expect(CIRCUIT_COOLDOWN_MS).toBe(30_000);
  });
});
