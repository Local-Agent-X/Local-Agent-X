import { describe, expect, it } from "vitest";
import {
  ProviderHttpError,
  carriedErrorFields,
  connectionRefusedOnLoopback,
  parseRetryAfter,
  providerErrorCode,
  providerErrorFields,
  providerErrorFieldsOf,
  rateLimitSummary,
} from "./provider-error.js";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const at = (ms: number) => new Date(NOW + ms);
const epochSeconds = (ms: number) => String(Math.round((NOW + ms) / 1000));
const HOUR = 3_600_000;

describe("parseRetryAfter", () => {
  it("reads Retry-After in seconds, from a Headers or a plain record", () => {
    expect(parseRetryAfter({ headers: new Headers({ "Retry-After": "7" }) }, NOW)).toBe(7000);
    expect(parseRetryAfter({ headers: { "Retry-After": "7" } }, NOW)).toBe(7000);
    expect(parseRetryAfter({ headers: { "retry-after": ["2.5"] } }, NOW)).toBe(2500);
  });

  it("reads Retry-After as an HTTP-date, and a date already past as no wait said", () => {
    expect(parseRetryAfter({ headers: { "retry-after": at(7000).toUTCString() } }, NOW)).toBe(7000);
    expect(parseRetryAfter({ headers: { "retry-after": at(-5000).toUTCString() } }, NOW)).toBeUndefined();
  });

  it("reads a bare number as seconds, as a Unix time in seconds, or as a Unix time in ms", () => {
    expect(parseRetryAfter({ headers: { "retry-after": "7" } }, NOW)).toBe(7000);
    expect(parseRetryAfter({ headers: { "retry-after": epochSeconds(7000) } }, NOW)).toBe(7000);
    expect(parseRetryAfter({ headers: { "retry-after": String(NOW + 7000) } }, NOW)).toBe(7000);
  });

  it("returns undefined for a wait that cannot be one: past, or longer than a day", () => {
    expect(parseRetryAfter({ headers: { "retry-after": epochSeconds(-60_000) } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after": String(NOW - 60_000) } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after": String(25 * 3600) } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after": at(25 * HOUR).toUTCString() } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after-ms": String(25 * HOUR) } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ message: "try again in 2000 minutes" })).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after": String(24 * 3600) } }, NOW)).toBe(24 * HOUR);
  });

  it("prefers retry-after-ms to Retry-After", () => {
    expect(parseRetryAfter({ headers: { "retry-after-ms": "1500", "retry-after": "7" } }, NOW)).toBe(1500);
  });

  it("reads the reset header of a spent Anthropic limit, not of one with room left", () => {
    const headers = new Headers({
      "anthropic-ratelimit-tokens-remaining": "0",
      "anthropic-ratelimit-tokens-reset": at(7000).toISOString(),
      "anthropic-ratelimit-requests-remaining": "40",
      "anthropic-ratelimit-requests-reset": at(60_000).toISOString(),
    });
    expect(parseRetryAfter({ status: 429, headers }, NOW)).toBe(7000);
  });

  it("reads x-ratelimit-reset-* durations and seconds", () => {
    const on429 = (headers: Record<string, string>) => parseRetryAfter({ status: 429, headers }, NOW);
    expect(on429({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "6m0s" })).toBe(360_000);
    expect(on429({ "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "20ms" })).toBe(20);
    expect(on429({ "x-ratelimit-remaining-tokens-minute": "0", "x-ratelimit-reset-tokens-minute": "7.5" })).toBe(7500);
    expect(on429({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": epochSeconds(7000) })).toBe(7000);
  });

  it("reads a reset header only when its limit says it is spent", () => {
    const on429 = (headers: Record<string, string>) => parseRetryAfter({ status: 429, headers }, NOW);
    expect(on429({ "x-ratelimit-remaining-requests": "499", "x-ratelimit-reset-requests": "1s" })).toBeUndefined();
    expect(on429({ "x-ratelimit-reset-requests": "1s" })).toBeUndefined();
    expect(on429({ "anthropic-ratelimit-tokens-reset": at(7000).toISOString() })).toBeUndefined();
  });

  it("reads reset headers only on a 429", () => {
    const headers = { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "6m0s" };
    expect(parseRetryAfter({ status: 503, headers }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers }, NOW)).toBeUndefined();
  });

  it("reads an Anthropic unified reset only when its status is rejected, a rejected window's first", () => {
    const unified = (windows: Record<string, string>) => new Headers({
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": epochSeconds(3 * HOUR),
      "anthropic-ratelimit-unified-5h-status": "allowed",
      "anthropic-ratelimit-unified-5h-reset": epochSeconds(HOUR),
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d-reset": epochSeconds(20 * HOUR),
      ...windows,
    });
    const on429 = (headers: Headers) => parseRetryAfter({ status: 429, headers }, NOW);
    expect(on429(unified({ "anthropic-ratelimit-unified-5h-status": "rejected" }))).toBe(HOUR);
    expect(on429(unified({ "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected" }))).toBe(20 * HOUR);
    expect(on429(unified({}))).toBe(3 * HOUR);
    expect(on429(unified({ "anthropic-ratelimit-unified-status": "allowed" }))).toBeUndefined();
  });

  it("compares spent limits before the one-day cap, so a days-long one is not traded for a shorter one", () => {
    const on429 = (headers: Record<string, string>) => parseRetryAfter({ status: 429, headers }, NOW);
    expect(on429({
      "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": epochSeconds(3 * HOUR),
      "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d-reset": epochSeconds(100 * HOUR),
    })).toBeUndefined();
    expect(on429({
      "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": epochSeconds(3 * HOUR),
      "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d-reset": epochSeconds(100 * HOUR),
    })).toBeUndefined();
    expect(on429({
      "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "1h0m0s",
      "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "30h0m0s",
    })).toBeUndefined();
  });

  it("does not take overage's reset as a usage window's", () => {
    expect(parseRetryAfter({ status: 429, headers: {
      "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": epochSeconds(3 * HOUR),
      "anthropic-ratelimit-unified-overage-status": "rejected", "anthropic-ratelimit-unified-overage-reset": epochSeconds(5 * HOUR),
    } }, NOW)).toBe(3 * HOUR);
  });

  it("reads the wait a message states", () => {
    expect(parseRetryAfter({ message: "Rate limit reached for gpt-5. Please try again in 1.5s." })).toBe(1500);
    expect(parseRetryAfter({ message: "busy: retry after 7 seconds" })).toBe(7000);
    expect(parseRetryAfter({ message: "try again in 20ms" })).toBe(20);
    expect(parseRetryAfter({ message: "Please retry in 2 minutes" })).toBe(120_000);
    expect(parseRetryAfter({ message: '{"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay": "7s"}]}' })).toBe(7000);
  });

  it("lets a header win over the message", () => {
    expect(parseRetryAfter({ headers: { "retry-after": "3" }, message: "try again in 9s" }, NOW)).toBe(3000);
  });

  it("returns undefined for garbage and for nothing said", () => {
    expect(parseRetryAfter({ headers: { "retry-after": "soon" } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after": "" } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ headers: { "retry-after": "Tomorrow, maybe" } }, NOW)).toBeUndefined();
    expect(parseRetryAfter({ message: "error on line 4291" })).toBeUndefined();
    expect(parseRetryAfter({ message: "retry after 2 attempts" })).toBeUndefined();
    expect(parseRetryAfter({})).toBeUndefined();
    expect(parseRetryAfter({ headers: null, message: "" })).toBeUndefined();
  });
});

describe("providerErrorCode", () => {
  it("reads error.code, then error.type, then error.status", () => {
    expect(providerErrorCode('{"error":{"code":"rate_limit_exceeded","type":"requests"}}')).toBe("rate_limit_exceeded");
    expect(providerErrorCode('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')).toBe("overloaded_error");
    expect(providerErrorCode({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } })).toBe("RESOURCE_EXHAUSTED");
  });

  it("returns undefined for a body with no error object or no identifier in it", () => {
    expect(providerErrorCode('{"error":"model is busy"}')).toBeUndefined();
    expect(providerErrorCode("<html>Bad Gateway</html>")).toBeUndefined();
    expect(providerErrorCode('{"error":{"code":"a sentence with spaces, not a code"}}')).toBeUndefined();
    expect(providerErrorCode(undefined)).toBeUndefined();
  });
});

describe("the fields of a refused reply", () => {
  it("take no wait from the rate-limit headers every reply carries when the status is not a 429", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-status": "allowed",
      "anthropic-ratelimit-unified-reset": epochSeconds(3 * HOUR),
      "anthropic-ratelimit-unified-5h-status": "allowed",
      "anthropic-ratelimit-unified-5h-reset": epochSeconds(HOUR),
      "x-ratelimit-remaining-requests": "0",
      "x-ratelimit-reset-requests": "6m0s",
    });
    expect(providerErrorFields(529, headers, '{"type":"error","error":{"type":"overloaded_error"}}', NOW)).toEqual({ statusCode: 529, providerCode: "overloaded_error" });
    expect(providerErrorFields(503, headers, "Service Unavailable", NOW)).toEqual({ statusCode: 503 });
  });

  it("take Codex's resets_in_seconds from a 429 body, and only a number", () => {
    const body = (resets: unknown) => JSON.stringify({ error: { type: "usage_limit_reached", message: "limit", resets_in_seconds: resets } });
    expect(providerErrorFields(429, new Headers(), body(1800), NOW)).toEqual({ statusCode: 429, retryAfterMs: 1_800_000, providerCode: "usage_limit_reached" });
    expect(providerErrorFields(429, new Headers(), body("1800"), NOW).retryAfterMs).toBeUndefined();
    expect(providerErrorFields(503, new Headers(), body(1800), NOW).retryAfterMs).toBeUndefined();
  });

  it("are the status, the wait and the code, and never a raw header or body", () => {
    const body = '{"type":"error","error":{"type":"rate_limit_error","message":"sk-ant-secret in a message"}}';
    const fields = providerErrorFields(429, new Headers({ "retry-after": "7", authorization: "Bearer sk-x" }), body, NOW);
    // The rate-limit summary keeps the rate-limit headers only: never authorization.
    expect(fields).toEqual({ statusCode: 429, retryAfterMs: 7000, providerCode: "rate_limit_error", rateLimit: "retry-after=7" });
  });

  it("on a 429, name the limit that was hit from the rate-limit headers, and keep no free text", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-5h-status": "rejected",
      "anthropic-ratelimit-unified-5h-reset": "1797400000",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "x-ratelimit-limit-requests": "a sentence with spaces, not a value",
      "retry-after": "3600",
      authorization: "Bearer sk-x",
    });
    expect(rateLimitSummary(429, headers)).toBe(
      "unified-5h-reset=1797400000 unified-5h-status=rejected unified-7d-status=allowed retry-after=3600");
    expect(rateLimitSummary(503, headers)).toBeUndefined();
    expect(rateLimitSummary(429, new Headers({ "content-type": "application/json" }))).toBeUndefined();
  });

  it("are read off a ProviderHttpError and off an HTTP client's error", () => {
    const thrown = new ProviderHttpError("Provider API error 503: busy", { statusCode: 503, retryAfterMs: 2000 });
    expect(providerErrorFieldsOf(thrown)).toEqual({ statusCode: 503, retryAfterMs: 2000 });
    const sdkError = Object.assign(new Error("429 Rate limit reached"), {
      status: 429, headers: new Headers({ "retry-after": "7" }), code: "rate_limit_exceeded",
    });
    expect(providerErrorFieldsOf(sdkError, NOW)).toEqual({ statusCode: 429, retryAfterMs: 7000, providerCode: "rate_limit_exceeded", rateLimit: "retry-after=7" });
    expect(providerErrorFieldsOf("a string")).toEqual({});
  });

  it("take no provider code from a socket error that has no HTTP status", () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -4077, syscall: "read" });
    expect(providerErrorFieldsOf(reset, NOW)).toEqual({});
    const fetchError = Object.assign(new Error("request failed, reason: socket hang up"), { type: "system", code: "ECONNRESET" });
    expect(providerErrorFieldsOf(fetchError, NOW)).toEqual({});
  });

  it("are carried from one event to the next with no undefined keys", () => {
    expect(carriedErrorFields({ statusCode: 529, retryAfterMs: undefined })).toEqual({ statusCode: 529 });
    expect(Object.keys(carriedErrorFields({}))).toEqual([]);
  });
});

describe("a connection refused with no reply", () => {
  const socket = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}:11434`), { code: "ECONNREFUSED", address, port: 11434, syscall: "connect" });
  const fetchFailed = (cause: unknown) => new TypeError("fetch failed", { cause });

  it("is on this machine at 127.0.0.0/8, ::1 or localhost, down fetch's cause chain", () => {
    expect(providerErrorFieldsOf(fetchFailed(socket("127.0.0.1")), NOW)).toEqual({ refusedOnLoopback: true });
    expect(providerErrorFieldsOf(fetchFailed(socket("127.0.0.2")), NOW)).toEqual({ refusedOnLoopback: true });
    expect(providerErrorFieldsOf(fetchFailed(socket("::1")), NOW)).toEqual({ refusedOnLoopback: true });
    // fetch to "localhost" tries both families and reports both.
    const both = Object.assign(new AggregateError([socket("::1"), socket("127.0.0.1")], ""), { code: "ECONNREFUSED" });
    expect(connectionRefusedOnLoopback(fetchFailed(both))).toBe(true);
    // The OpenAI SDK wraps fetch's error once more ("Connection error.").
    expect(connectionRefusedOnLoopback(new Error("Connection error.", { cause: fetchFailed(socket("127.0.0.1")) }))).toBe(true);
  });

  it("reads the refusal's text when no socket error is attached", () => {
    expect(connectionRefusedOnLoopback({ message: "dial tcp [::1]:11434: connect: connection refused" })).toBe(true);
    expect(connectionRefusedOnLoopback({ message: "connect ECONNREFUSED localhost:1234" })).toBe(true);
    expect(connectionRefusedOnLoopback({ message: "connect ECONNREFUSED localhost.example.com:443" })).toBe(false);
    expect(connectionRefusedOnLoopback({ message: "127.0.0.1:11434 returned 503" })).toBe(false);
  });

  it("is not this machine at any other address, and not a refusal when there was a reply", () => {
    expect(providerErrorFieldsOf(fetchFailed(socket("203.0.113.7")), NOW)).toEqual({ unreachable: true });
    expect(connectionRefusedOnLoopback(fetchFailed(new Error("getaddrinfo ENOTFOUND localhost")))).toBe(false);
    expect(providerErrorFieldsOf(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:80"), { status: 502 }), NOW)).toEqual({ statusCode: 502 });
  });

  it("is carried from one event to the next", () => {
    expect(carriedErrorFields({ refusedOnLoopback: true })).toEqual({ refusedOnLoopback: true });
    expect(carriedErrorFields({ refusedOnLoopback: false })).toEqual({});
    expect(connectionRefusedOnLoopback({ message: "fetch failed", refusedOnLoopback: true })).toBe(true);
  });
});

describe("the connection itself is down", () => {
  const socket = (code: string, extra: object = {}) => Object.assign(new Error(code), { code, ...extra });
  const fetchFailed = (cause: unknown) => new TypeError("fetch failed", { cause });
  const down = { unreachable: true, connectionDown: true };

  it.each([
    ["ENOTFOUND", {}], ["EAI_AGAIN", {}], ["ENETUNREACH", {}], ["ENETDOWN", {}], ["EHOSTUNREACH", {}], ["UND_ERR_CONNECT_TIMEOUT", {}],
    ["ETIMEDOUT", { syscall: "connect" }],
  ])("when nothing answered at all: %s", (code, extra) => {
    expect(providerErrorFieldsOf(fetchFailed(socket(code, extra)), NOW)).toEqual(down);
    // An SDK's timeout or connection error, with fetch's under it.
    expect(providerErrorFieldsOf(new Error("Request timed out.", { cause: fetchFailed(socket(code, extra)) }), NOW)).toEqual(down);
  });

  it("not when any address refused, when it dropped once made, or when there was a reply", () => {
    const mixed = new AggregateError([socket("ENETUNREACH"), socket("ECONNREFUSED", { address: "203.0.113.7" })]);
    expect(providerErrorFieldsOf(fetchFailed(mixed), NOW)).toEqual({ unreachable: true });
    for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]) {
      expect(providerErrorFieldsOf(fetchFailed(socket(code)), NOW)).toEqual({});
    }
    expect(providerErrorFieldsOf(Object.assign(new Error("bad gateway", { cause: socket("ENOTFOUND") }), { status: 502 }), NOW)).toEqual({ statusCode: 502 });
  });

  it("is carried from one event to the next, and never beside a refusal on this machine", () => {
    expect(carriedErrorFields(down)).toEqual(down);
    expect(carriedErrorFields({ connectionDown: true })).toEqual({});
    expect(carriedErrorFields({ ...down, refusedOnLoopback: true })).toEqual({ refusedOnLoopback: true });
  });
});
