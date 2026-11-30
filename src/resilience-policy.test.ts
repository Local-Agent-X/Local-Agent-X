// classifyProviderError over the bodies providers really send: the category,
// whether a resend may succeed, the wait asked for, and what to change before
// resending. Each row is a provider's own refusal, as its transport puts it on
// the error event (message, status, retryAfterMs, providerCode).
import { describe, expect, it } from "vitest";
import { classify, classifyProviderError, isRetryable, retrySignalForToolResult, type ProviderErrorVerdict } from "./resilience-policy.js";

const NO_HINTS = { compact: false, stripImages: false, shrinkImages: false };

type Row = [
  label: string,
  event: { message: string; statusCode?: number; retryAfterMs?: number; providerCode?: string },
  expected: Omit<ProviderErrorVerdict, "hints"> & { hints?: Partial<ProviderErrorVerdict["hints"]> },
];

const ROWS: Row[] = [
  ["Anthropic 529 overloaded_error",
    { message: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', statusCode: 529, providerCode: "overloaded_error" },
    { category: "overload", retryable: true, retryAfterMs: undefined }],
  ["Anthropic 400 prompt too long",
    { message: '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 214315 tokens > 200000 maximum"}}', statusCode: 400, providerCode: "invalid_request_error" },
    { category: "contextOverflow", retryable: false, retryAfterMs: undefined, hints: { compact: true } }],
  ["Anthropic 400 Could not process image",
    { message: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.1.image.source.base64: Could not process image"}}', statusCode: 400, providerCode: "invalid_request_error" },
    { category: "imageCorrupt", retryable: false, retryAfterMs: undefined, hints: { stripImages: true } }],
  ["Anthropic 400 image over 5 MB",
    { message: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.1.image.source.base64: image exceeds 5 MB maximum: 7340032 bytes > 5242880 bytes"}}', statusCode: 400, providerCode: "invalid_request_error" },
    { category: "imageTooLarge", retryable: false, retryAfterMs: undefined, hints: { shrinkImages: true } }],
  ["Anthropic 413 request_too_large",
    { message: '{"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum allowed number of bytes."}}', statusCode: 413, providerCode: "request_too_large" },
    { category: "contextOverflow", retryable: false, retryAfterMs: undefined, hints: { compact: true } }],
  ["Anthropic 400 credit balance too low",
    { message: '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}', statusCode: 400, providerCode: "invalid_request_error" },
    { category: "billing", retryable: false, retryAfterMs: undefined }],
  ["OpenAI 429 rate_limit_exceeded with a reset",
    { message: "Rate limit reached for gpt-4o in organization org-abc on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2s. Visit https://platform.openai.com/account/rate-limits to learn more.", statusCode: 429, retryAfterMs: 2000, providerCode: "rate_limit_exceeded" },
    { category: "rateLimit", retryable: true, retryAfterMs: 2000 }],
  ["OpenAI 429 insufficient_quota",
    { message: "You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.", statusCode: 429, providerCode: "insufficient_quota" },
    { category: "billing", retryable: false, retryAfterMs: undefined }],
  ["OpenAI 404 model_not_found",
    { message: "The model `gpt-9` does not exist or you do not have access to it.", statusCode: 404, providerCode: "model_not_found" },
    { category: "modelNotFound", retryable: false, retryAfterMs: undefined }],
  ["Gemini 429 RESOURCE_EXHAUSTED with RetryInfo",
    { message: 'HTTP 429: {"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"17s"}]}}', statusCode: 429, retryAfterMs: 17_000, providerCode: "RESOURCE_EXHAUSTED" },
    { category: "rateLimit", retryable: true, retryAfterMs: 17_000 }],
  ["Gemini 429 RESOURCE_EXHAUSTED with no RetryInfo",
    { message: 'HTTP 429: {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}', statusCode: 429, providerCode: "RESOURCE_EXHAUSTED" },
    { category: "rateLimit", retryable: true, retryAfterMs: undefined }],
  ["Gemini 429 quota sentence, RESOURCE_EXHAUSTED, no RetryInfo",
    { message: 'HTTP 429: {"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}', statusCode: 429, providerCode: "RESOURCE_EXHAUSTED" },
    { category: "rateLimit", retryable: true, retryAfterMs: undefined }],
  ["429 rate limit or quota, no wait",
    { message: "Rate limit or quota exceeded", statusCode: 429 },
    { category: "rateLimit", retryable: true, retryAfterMs: undefined }],
  ["429 Too Many Requests: quota exceeded",
    { message: "429 Too Many Requests: quota exceeded", statusCode: 429 },
    { category: "rateLimit", retryable: true, retryAfterMs: undefined }],
  ["a provider's bare 404",
    { message: "Not Found", statusCode: 404 },
    { category: "modelNotFound", retryable: false, retryAfterMs: undefined }],
  ["500 that mentions billing",
    { message: "Internal Server Error: billing endpoint failed", statusCode: 500 },
    { category: "overload", retryable: true, retryAfterMs: undefined }],
  ["503 that mentions billing",
    { message: "billing service failed to respond", statusCode: 503 },
    { category: "overload", retryable: true, retryAfterMs: undefined }],
  ["Gemini 400 Unable to process input image",
    { message: 'HTTP 400: {"error":{"code":400,"message":"Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting","status":"INVALID_ARGUMENT"}}', statusCode: 400, providerCode: "INVALID_ARGUMENT" },
    { category: "imageCorrupt", retryable: false, retryAfterMs: undefined, hints: { stripImages: true } }],
  ["xAI 403 spending limit",
    { message: "Your team 0a1b2c3d has either used all available credits or reached its monthly spending limit. To continue making API requests, please purchase more credits or raise your spending limit.", statusCode: 403 },
    { category: "billing", retryable: false, retryAfterMs: undefined }],
  ["Ollama 400 failed to load image",
    { message: "Ollama error 400: failed to load image", statusCode: 400 },
    { category: "imageCorrupt", retryable: false, retryAfterMs: undefined, hints: { stripImages: true } }],
  ["Codex 401 token expired",
    { message: '{"error":{"message":"Your authentication token has expired. Please try signing in again.","type":"invalid_request_error","code":"token_expired"}}', statusCode: 401, providerCode: "token_expired" },
    { category: "auth", retryable: false, retryAfterMs: undefined }],
];

describe("classifyProviderError over real provider bodies", () => {
  it.each(ROWS)("%s", (_label, event, expected) => {
    expect(classifyProviderError(event)).toEqual({ ...expected, hints: { ...NO_HINTS, ...expected.hints } });
  });

  it("reads a wait the message gives when the event carried none", () => {
    const gemini = 'HTTP 429: {"error":{"code":429,"message":"You exceeded your current quota.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"7s"}]}}';
    expect(classifyProviderError({ message: gemini, statusCode: 429 })).toMatchObject({ category: "rateLimit", retryable: true, retryAfterMs: 7000 });
  });

  it("reads a quota that names its window as a rate limit, without a wait", () => {
    const daily = "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier";
    expect(classifyProviderError({ message: daily, statusCode: 429 }).category).toBe("rateLimit");
    expect(classifyProviderError({ message: "Quota exceeded for quota metric 'Requests' per minute", statusCode: 429 }).category).toBe("rateLimit");
  });

  it("a quota error with a reset stays a rate limit; the same words without one are billing", () => {
    expect(classify({ message: "insufficient_quota", retryAfterMs: 5000 })).toBe("rateLimit");
    expect(classify({ message: "insufficient_quota" })).toBe("billing");
    expect(classify({ status: 402 })).toBe("billing");
  });

  it("keeps a local runtime's tool-call parse failure out of the overload its 500 would make it", () => {
    expect(classifyProviderError({ message: "500 failed to parse tool call arguments", statusCode: 500 })).toMatchObject({ category: "malformedToolCall", retryable: false });
  });

  it("none of the new categories is retried, by category or for a replay-safe tool", () => {
    const effect = { class: "read-only" } as const;
    for (const message of ["insufficient credits", "The model `x` does not exist", "Could not process image", "image exceeds 5 MB maximum"]) {
      expect(isRetryable(new Error(message)), message).toBe(false);
      expect(isRetryable(new Error(message), { effect }), message).toBe(false);
      expect(retrySignalForToolResult({ content: message, isError: true }, effect), message).toBeNull();
    }
    expect(retrySignalForToolResult({ content: "Not Found", isError: true, metadata: { status: 404 } }, effect)).toBeNull();
    expect(retrySignalForToolResult({ content: "Payment Required", isError: true, metadata: { status: 402 } }, effect)).toBeNull();
  });
});

// The message is often a tool's text: "quota" in a path or a filename is not
// a provider's refusal (runtime-coupling audit 2026-10-15, #15).
describe("quota in a tool's text", () => {
  it("is not billing when it is part of a path, a filename or a disk quota", () => {
    for (const message of [
      "File not found: src/quota/limits.ts",
      "ENOENT: no such file or directory, open 'C:\\data\\quota\\report.json'",
      "Wrote reports/quota_report.csv",
      "cp: error writing 'out.bin': Disk quota exceeded",
    ]) {
      expect(classify(new Error(message)), message).not.toBe("billing");
      expect(classify({ message, status: 404 }), message).not.toBe("billing");
    }
  });

  it("is not a rate limit when quota_exceeded is an identifier or a filename", () => {
    for (const message of [
      "Error: ENOENT: no such file or directory, open 'src/errors/quota_exceeded.ts'",
      "ReferenceError: QUOTA_EXCEEDED is not defined",
      "grep: quota_exceeded: No such file or directory",
    ]) {
      expect(classify(new Error(message)), message).toBe("unknown");
    }
  });

  it("a provider's short code never turns an untransient 4xx into a retry", () => {
    expect(classifyProviderError({ message: "400 bad", statusCode: 400, providerCode: "timeout" })).toMatchObject({ category: "unknown", retryable: false });
    expect(classifyProviderError({ message: "409 conflict", statusCode: 409, providerCode: "overloaded" })).toMatchObject({ category: "unknown", retryable: false });
    expect(classifyProviderError({ message: "400 bad", statusCode: 400, providerCode: "quota_exceeded" }).retryable).toBe(false);
  });

  it("still reads the same messages under a 404 status", () => {
    for (const message of ["File not found: src/quota/limits.ts", "Wrote reports/quota_report.csv"]) {
      expect(classify({ message, status: 404 }), message).not.toBe("billing");
    }
  });

  it("is still read in a provider's sentence: a bare quota is a limit, OpenAI's wall is billing", () => {
    expect(classify(new Error("Quota exceeded."))).toBe("rateLimit");
    expect(classify(new Error("You exceeded your current quota."))).toBe("billing");
    expect(classify(new Error("You exceeded your current quota. Rate limit reached for requests."))).toBe("rateLimit");
  });
});

// Money words in a tool's text or on a transient failure are not billing:
// only the provider's own out-of-credit phrases are judged ahead of the status.
describe("money words outside a refusal", () => {
  it("leaves a dropped connection or a 5xx that mentions billing or payment retryable", () => {
    expect(classify(new Error("Error: payment webhook failed with ECONNRESET"))).toBe("network");
    expect(classify({ status: 500, message: "Internal Server Error: billing endpoint failed" })).toBe("overload");
    expect(classify({ statusCode: 503, message: "billing service failed to respond" })).toBe("overload");
    expect(classify({ status: 503, message: "Your credit balance is too low" })).toBe("overload");
  });

  it("reads looser money words as billing only on a 402 or 403", () => {
    expect(classify({ status: 403, message: "billing account is inactive" })).toBe("billing");
    expect(classify({ status: 403, message: "Forbidden" })).toBe("auth");
    expect(classify(new Error("payment declined by the card issuer"))).not.toBe("billing");
  });
});

describe("what classify() reads for every caller, not only a provider's reply", () => {
  it("does not call a tool's fetched 404 a missing model", () => {
    expect(classify({ status: 404, message: "HTTP 404 Not Found" })).toBe("unknown");
    expect(classify(new Error("HTTP 404 Not Found"))).toBe("unknown");
  });

  it("does not call an image count or a display note an image too large", () => {
    expect(classify(new Error("total image count exceeds 100"))).not.toBe("imageTooLarge");
    expect(classify(new Error("Image too large to display"))).not.toBe("imageTooLarge");
    expect(classify(new Error("image dimensions exceed max allowed size: 9000x9000"))).toBe("imageTooLarge");
  });

  it("does not read failover's runtime-reconstruction code as a retryable timeout", () => {
    expect(classify(new Error("runtime_reconstruction_unavailable"))).not.toBe("timeout");
  });
});
