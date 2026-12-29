// ResiliencePolicy — the single seam for "is this error retryable?" Owns error
// classification (including context overflow, which the turn loop answers with
// compaction) and retryability (error category + explicit tool effect
// eligibility). It also holds the model-call backoff curve (`backoffMs`, used
// by canonical-loop/adapters/transport-retry.ts) and the tool circuit breaker's
// thresholds (read by circuit-breaker.ts). Not every wait is here yet:
// auto-retry.ts (a tool call's retries) keeps its own curve, and
// ops/heartbeat.ts (per op type) and classifiers/classify-with-llm.ts (the
// classifier model) keep breakers of their own. Folding those in changes behavior.

import type { ToolDefinition, ToolEffect, ToolResult } from "./types.js";
import { parseRetryAfter, providerErrorFieldsOf, type ProviderErrorFields } from "./provider-error.js";

export type ErrorCategory =
  | "network"
  | "auth"
  | "billing"
  | "model"
  | "modelNotFound"
  | "tool"
  | "timeout"
  | "rateLimit"
  | "overload"
  | "contentFilter"
  | "contextOverflow"
  | "imageCorrupt"
  | "imageTooLarge"
  | "imageCount"
  | "imagesUnsupported"
  | "malformedToolCall"
  | "unknown";

// ── Circuit-breaker thresholds (the state machine in circuit-breaker.ts
//    reads these; configureCircuitBreaker can still override at runtime). ──
export const CIRCUIT_FAILURE_THRESHOLD = 4;
export const CIRCUIT_COOLDOWN_MS = 30_000;

const UNKNOWN_EFFECT: ToolEffect = Object.freeze({ class: "non-idempotent" });

// Categories worth retrying: the failure is environmental, not the caller's
// fault. auth/billing/model/modelNotFound/tool/contentFilter and a rejected
// image won't improve on a retry.
const RETRYABLE_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  "network",
  "timeout",
  "rateLimit",
  "overload",
]);

function extractMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    if (typeof e.message === "string") return e.message;
    if (typeof e.error === "string") return e.error;
  }
  return String(error ?? "");
}

function extractStatusCode(error: unknown): number | undefined {
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    if (typeof e.status === "number") return e.status;
    if (typeof e.statusCode === "number") return e.statusCode;
    if (typeof e.code === "number") return e.code;
  }
  return undefined;
}

/**
 * One category's signals: the status codes that mean it, and the phrases a
 * message carries when no code came with it. Phrases are word-bounded and
 * qualified: the message is often a TOOL's text — a file path, a line number,
 * the contents of something the agent read — so "src/network/config.ts" is not
 * a network error and "line 4291" is not a 429 (runtime-coupling audit
 * 2026-10-15, #15). A status code is judged first, across every category,
 * before any wording. `providerOnly`: the wording is read only in a
 * provider's reply (classifyProviderError), never in a tool's text.
 */
interface CategorySignals { category: ErrorCategory; codes?: (code: number) => boolean; phrases: RegExp[]; providerOnly?: true }

/**
 * Out of money or credit, in the provider's own words: the account cannot pay
 * for the request, and no retry or wait helps until someone tops it up.
 * Anthropic's "Your credit balance is too low" (a 400), xAI's "monthly
 * spending limit" (a 403), OpenRouter's "Insufficient credits" and DeepSeek's
 * "Insufficient Balance" (402s). Judged ahead of the status code, since these
 * ride a 400 or a 403 that would otherwise read as a bad request or a
 * rejected key.
 */
const BILLING_PHRASE = /\bcredit balance is too low\b|\bspending limit\b|\bused all available credits\b|\bpayment required\b|\binsufficient[ _](?:credits?|balance|funds)\b|\b(?:HTTP|status|error)[ _:]*402\b/i;
/**
 * Looser money wording ("payment declined", "credits exhausted"). A tool's
 * text about a user's payments app reads the same ("payment webhook failed
 * with ECONNRESET"), so only a 402 or a 403 makes it billing.
 */
const BILLING_ON_REFUSAL = /\b(?:billing|payment)\b[^.\n]{0,40}\b(?:exhausted|hard limit|declined|failed|overdue|inactive|not active|suspended)\b|\bcredits?\b[^.\n]{0,40}\b(?:exhausted|depleted|ran out|run out)\b/i;
/** The statuses a money refusal rides. A 5xx that mentions billing is the
 *  overload its status says, and is retried like one. */
const REFUSAL_STATUS: ReadonlySet<number> = new Set([400, 402, 403, 429]);

/**
 * A quota refusal, read as a rate limit. "quota" must stand as a word of its
 * own: in a path ("src/quota/limits.ts"), a filename ("quota_report.csv") or a
 * disk quota it is a tool's text, not a provider's refusal.
 */
const QUOTA_PHRASE = /\binsufficient_quota\b|(?<![\w/\\.-])(?<!\bdisk )quota(?![\w/\\-]|\.\w)/i;
/** OpenAI's quota wall, which only paying lifts: its insufficient_quota code
 *  and the sentence that goes with it. A bare "quota exceeded" is a limit. */
const QUOTA_WALL = /\binsufficient_quota\b|\bcheck your plan and billing details\b|\bexceeded your current quota\b/i;
/** A quota that names its window ("per minute", Google's "PerDay") resets. */
const QUOTA_WINDOW = /\b[Pp]er[\s_-](?:second|minute|hour|day)\b|Per(?:Second|Minute|Hour|Day)/;
/** A quota refusal that calls itself a rate limit lifts, and so does Google's
 *  RESOURCE_EXHAUSTED, which carries OpenAI's quota sentence word for word. */
const QUOTA_IS_A_LIMIT = /\brate.?limit|\btoo many requests\b|\bthrottl(?:ed|ing|e)\b|\bRESOURCE_EXHAUSTED\b/i;

/** Whether the refusal says when it lifts: a wait the provider asked for, in
 *  its fields, headers or wording, a named window, or rate-limit wording. */
function saysWhenItLifts(error: unknown, message: string): boolean {
  return providerErrorFieldsOf(error).retryAfterMs !== undefined
    || parseRetryAfter({ message }) !== undefined
    || QUOTA_WINDOW.test(message)
    || QUOTA_IS_A_LIMIT.test(message);
}

/**
 * Whether the account cannot pay: a 402; the provider's out-of-credit words on
 * a refusal's status or on none; looser money words on a 403; or OpenAI's
 * quota wall with no reset signal (OpenAI's 429 insufficient_quota says
 * nothing about when it lifts; Gemini's RESOURCE_EXHAUSTED does).
 */
function isBillingRefusal(error: unknown, message: string, code: number | undefined): boolean {
  if (code === 402) return true;
  if (code !== undefined && !REFUSAL_STATUS.has(code)) return false;
  if (BILLING_PHRASE.test(message)) return true;
  if (code === 403 && BILLING_ON_REFUSAL.test(message)) return true;
  return QUOTA_WALL.test(message) && !saysWhenItLifts(error, message);
}

const SIGNALS: CategorySignals[] = [
  {
    category: "rateLimit",
    codes: (code) => code === 429,
    phrases: [/\brate.?limit(?:s|ed|ing)?\b|\brate_limit\b|\btoo many requests\b|\bthrottl(?:ed|ing|e)\b|\b429\b/i, QUOTA_PHRASE],
  },
  {
    category: "auth",
    codes: (code) => code === 401 || code === 403,
    phrases: [
      /\bunauthorized\b|\bforbidden\b|\binvalid.?api.?key\b|\binvalid_api_key\b|\btoken.?expired\b|\bexpired_token\b|\bpermission.?denied\b|\b401\b|\b403\b/i,
      /\bauthentication\b[^.\n]{0,40}\bfail/i,
    ],
  },
  {
    category: "contentFilter",
    phrases: [/\bcontent_filter\b|\bcontent.?filter\b|\bcontent moderation\b|\bcontent policy\b|\bsafety filter\b|\bmoderation loop\b/i],
  },
  {
    category: "timeout",
    codes: (code) => code === 408 || code === 504,
    phrases: [/\btime[d]?.?out\b|\betimedout\b|\besockettimedout\b|\bdeadline.?exceeded\b/i],
  },
  {
    category: "network",
    phrases: [
      /\beconnrefused\b|\beconnreset\b|\benotfound\b|\beai_again\b|\bgetaddrinfo\b|\bsocket hang up\b|\bfetch failed\b|\bnetworkerror\b/i,
      /\bnetwork (?:error|failure|unreachable|is unreachable|request failed|connection)\b|\bdns (?:lookup|resolution|error|failure)\b/i,
      // Node's fetch (undici) when the connection drops mid-body: the error is
      // just "terminated" (cause: "other side closed", UND_ERR_SOCKET). Only as
      // the whole message or after a "...: " prefix, so a tool's "process was
      // terminated" stays a tool error (glasses chat, 2026-11-27).
      /(?:^|:\s)terminated\s*$|\bother side closed\b|\bund_err_socket\b/i,
    ],
  },
  {
    // The runtime could not parse the model's own tool-call text and failed
    // the response (Ollama on Qwen: "XML syntax error on line 4: element
    // <function> closed by </parameter>"; llama.cpp / vLLM: "failed to parse
    // tool call …"). Not retryable as sent at the transport: the turn loop
    // re-drives the model with the error (turn-loop/malformed-tool-call.ts).
    // Ahead of overload, whose bare "500" a runtime's message may also carry.
    category: "malformedToolCall",
    phrases: [
      /\bXML syntax error\b/i,
      /\b(?:fail(?:ed)?|unable|error)\b.{0,20}\bpars(?:e|ing)\b.{0,40}\b(?:tool|function)[ _-]?calls?\b/i,
      /\b(?:tool|function)[ _-]?calls?\b.{0,40}\b(?:malformed|invalid json|could not be parsed|parse error)\b/i,
    ],
  },
  {
    // The model takes no images at all: OpenAI's "image_url is only supported
    // by certain models", "this model does not support image input" (xAI, LM
    // Studio), DeepSeek's "unknown variant `image_url`, expected `text`",
    // Ollama's "missing data required for image input", vLLM's "is not a
    // multimodal model", OpenRouter's "No endpoints found that support image
    // input". The request goes without its images. Ahead of overload, like
    // every image row. A provider's reply only: a tool's "this tool cannot
    // take images" is the tool's error, not the model's.
    category: "imagesUnsupported",
    providerOnly: true,
    phrases: [
      /\bimage_url is only supported by certain models\b|\bunknown variant `?image_url`?|\bmissing data required for image input\b|\bnot a multimodal model\b|\bno endpoints found that support image input\b/i,
      /\b(?:does not|doesn't|do not|cannot|can't) (?:support|accept|take) (?:images?|vision)\b|\b(?:images?|vision)(?: inputs?)? (?:is|are) not (?:supported|enabled)\b/i,
    ],
  },
  {
    // More images than the model takes in one request ("too many images",
    // OpenAI's "Too many images in request. Max is 500.", "total image count
    // exceeds 100", "a maximum of 100 images"). The oldest go. Ahead of
    // overload, so a limit of 500 is not read as a 500. A provider's reply
    // only, like the one above.
    category: "imageCount",
    providerOnly: true,
    phrases: [
      /\btoo many images\b|\b(?:at most|maximum of|max(?:imum)? is|up to)\s*\d+\s*images?\b/i,
      /\bimages?\b[^.\n]{0,20}\b(?:count|number)\b[^.\n]{0,30}\b(?:exceed(?:s|ed)?|too (?:many|high)|more than|limit)\b|\b(?:number|count) of images\b[^.\n]{0,40}\b(?:exceed(?:s|ed)?|too (?:many|high)|more than|limit|maximum)\b/i,
    ],
  },
  {
    // An image the provider will not take because of its size (Anthropic's
    // "image exceeds 5 MB maximum", "image dimensions exceed max allowed
    // size"): sent smaller, it is accepted. A size word must come with it, so
    // "total image count exceeds 100" is not shrunk. Ahead of imageCorrupt, so
    // "could not process image: too large (8 MB)" is shrunk, not dropped.
    // Ahead of overload, like every image row: a local runtime's "500 image
    // exceeds 20 MB" is the image, not a 500.
    category: "imageTooLarge",
    phrases: [
      /\bimage_too_large\b/i,
      /\bimages?\b[^.\n]{0,40}\b(?:too large|too big|exceed(?:s|ed)?)\b[^.\n]{0,40}\b(?:[KMG]B|bytes?|pixels?|px|dimensions?|size|resolution)\b/i,
      /\bimages?\b[^.\n]{0,20}\b(?:size|dimensions?|resolution)\b[^.\n]{0,40}\b(?:too large|too big|exceed(?:s|ed)?)\b/i,
    ],
  },
  {
    // An image the provider cannot read at all: Anthropic's "Could not process
    // image", Gemini's "Unable to process input image", Ollama's "failed to
    // load image" / "image: unknown format", vLLM's (PIL) "cannot identify
    // image file", OpenAI's "You uploaded an unsupported image" and "does not
    // represent a valid image" (codes invalid_image, invalid_image_format).
    // Resending it as is fails the same way: it is re-encoded or left out.
    // Anthropic's "specified using the image/png media type, but the image
    // appears to be a image/jpeg image" is one: the label, not the bytes, is
    // wrong, and re-encoding relabels it (2026-12-16).
    category: "imageCorrupt",
    phrases: [/\bspecified using the image\/[\w.+-]+ media type\b|\bimage appears to be an? image\/[\w.+-]+ image\b/i, /\bcould not process image\b|\bunable to process (?:the )?input image\b|\bfailed to (?:load|decode|process|read) (?:the )?image\b|\binvalid[ _]image(?:_format)?\b|\bunsupported image\b|\bdoes not represent a valid image\b|\bcannot identify image file\b|\bimage\b[^.\n]{0,30}\b(?:unknown format|is corrupt(?:ed)?|(?:could not|cannot) be (?:decoded|processed|read))\b/i],
  },
  {
    // The request is bigger than the model's window. Providers ship it as HTTP
    // 400 (Anthropic "prompt is too long: X tokens > Y maximum", OpenAI "This
    // model's maximum context length is ..."; Ollama / llama.cpp "request
    // (65541 tokens) exceeds the available context size"), so the wording
    // decides, ahead of "model", and ahead of overload, whose bare "500" a
    // local runtime's message may carry. Not retryable as sent: the turn loop
    // compacts, then resends. "no user query found in messages" is a chat
    // template (Qwen's) left with no user message, which LAX always sends: the
    // runtime cut it out of the front to fit, and answered 500 (2026-12-27).
    category: "contextOverflow",
    codes: (code) => code === 413,
    phrases: [/\b(payload too large|request entity too large|max(_|imum)? tokens?|content too long|prompt is too long|maximum context length|context (length|window|size)\b.{0,60}\bexceed|exceeds?\b.{0,60}\bcontext (length|window|size)|input is too long)\b/i, /\bno user query found in messages\b/i, /\blonger than the context (length|window|size)\b/i, /\binput token count\b.{0,60}\bexceed/i],
  },
  {
    category: "overload",
    codes: (code) => code >= 500 && code < 600,
    phrases: [/\boverloaded?\b|\bservice unavailable\b|\b500\b|\b502\b|\b503\b|\b504\b|\b529\b|\bbad gateway\b|\bgateway time/i, /\binternal server error\b|\b(?:at|over) capacity\b/i],
  },
  {
    // The model the request names does not exist, or this key cannot see it:
    // OpenAI's 404 model_not_found, Anthropic's 404 not_found_error, Ollama's
    // "model 'x' not found, try pulling it first". Ahead of "model", whose
    // bare word each of them carries. No status code: a tool's 404 is a page
    // it fetched; a provider's bare 404 is read in classifyProviderError.
    category: "modelNotFound",
    phrases: [/\bmodel_not_found\b|\b(?:unknown|invalid|unsupported) model\b|\bno such model\b|\bmodel\b[^.\n]{0,60}\b(?:not found|does not exist|doesn't exist)\b/i],
  },
  {
    category: "model",
    phrases: [/\bcontext.?length\b|\bmax.?tokens\b|\btoken limit\b|\bmodel\b/i],
  },
  {
    category: "tool",
    phrases: [/\btool\b|\bfunction.?call\b|\binvalid.?argument\b|\bschema\b|\bparameter\b/i],
  },
];

/** Map any thrown value to a single ErrorCategory: billing first
 *  (isBillingRefusal), then by status code, then by wording in category order. */
export function classify(error: unknown): ErrorCategory {
  return categorize(error, false);
}

/** classify(); with `providerReply`, a bare 404 is the model the request
 *  named, since it was the provider's endpoint that answered, and the
 *  provider-only wording is read too. */
function categorize(error: unknown, providerReply: boolean): ErrorCategory {
  const message = extractMessage(error);
  const code = extractStatusCode(error);
  if (isBillingRefusal(error, message, code)) return "billing";
  if (code !== undefined) {
    if (providerReply && code === 404) return "modelNotFound";
    for (const { category, codes } of SIGNALS) if (codes?.(code)) return category;
  }
  for (const { category, phrases, providerOnly } of SIGNALS) {
    if (providerOnly && !providerReply) continue;
    if (phrases.some((re) => re.test(message))) return category;
  }
  return "unknown";
}

/**
 * Refusals whose wording is the diagnosis whatever the status says. A local
 * runtime fails a response it could not parse the model's tool call from with
 * a 500, and many report a refused image as a 500 too ("missing data required
 * for image input", "failed to load image"), and an oversized prompt too; read
 * by status they would be a retried overload, so a 5xx is dropped for them. A malformed tool call
 * drops any status, as it did before the image rows joined it.
 */
const WORDING_OVER_5XX: ReadonlySet<ErrorCategory> = new Set(["imageCorrupt", "imageTooLarge", "imageCount", "imagesUnsupported", "contextOverflow"]);

function keepsStatus(statusCode: number | undefined, said: string): statusCode is number {
  if (typeof statusCode !== "number") return false;
  const worded = categorize({ message: said }, true);
  if (worded === "malformedToolCall") return false;
  return !(statusCode >= 500 && statusCode < 600 && WORDING_OVER_5XX.has(worded));
}

/** What a provider's error event says to do next, so a caller reads it here
 *  instead of re-deriving it from the category. */
export interface ProviderErrorVerdict {
  category: ErrorCategory;
  /** Re-issuing the same request may succeed: the category is transient. */
  retryable: boolean;
  /** The wait the provider asked for, in ms, when it said one. */
  retryAfterMs: number | undefined;
  hints: {
    /** The request is over the model's window: compact, then resend. */
    compact: boolean;
    /** An image cannot be read, or the model takes none: resend without it
     *  (or, for one it cannot read, re-encoded). */
    stripImages: boolean;
    /** An image is too large: resend it smaller. */
    shrinkImages: boolean;
    /** More images than the model takes: resend with the newest only. */
    fewerImages: boolean;
  };
}

/**
 * Classify a provider's error event (or a transport's): its wording and short
 * error code, its status, and the wait it asked for, which is what tells a
 * quota that will lift from one only billing lifts. Where the wording is the
 * diagnosis and the status would make it a retried overload (a malformed
 * tool call, a refused image), the status is dropped (keepsStatus).
 */
export function classifyProviderError(ev: ProviderErrorFields & { message?: string; code?: string }): ProviderErrorVerdict {
  const said = `${ev.message ?? ev.code ?? ""} ${ev.providerCode ?? ""}`.trim();
  const retryAfterMs = typeof ev.retryAfterMs === "number"
    ? ev.retryAfterMs
    : parseRetryAfter({ status: ev.statusCode, message: ev.message });
  const keepStatus = keepsStatus(ev.statusCode, said);
  const judge = (message: string): ErrorCategory => categorize({
    message,
    ...(keepStatus ? { statusCode: ev.statusCode } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }, true);
  // The short code can say what the wording does not (billing, a missing
  // model, Google's RESOURCE_EXHAUSTED quota), but it never turns an error
  // nothing else marks as transient into a retry: a 400 whose code happens to
  // read "timeout" is still a 400.
  const withCode = judge(said);
  const withoutCode = judge(ev.message ?? ev.code ?? "");
  const worded = RETRYABLE_CATEGORIES.has(withCode) && withoutCode === "unknown" ? withoutCode : withCode;
  // A connection never made is the network's failure whatever the client calls
  // it: the OpenAI SDK's "Connection error." alone was read as unknown, so an
  // offline Grok or GPT turn failed at once where Claude's was waited out.
  const category = ev.unreachable ? "network" : worded;
  return {
    category,
    retryable: RETRYABLE_CATEGORIES.has(category),
    retryAfterMs,
    hints: {
      compact: category === "contextOverflow",
      stripImages: category === "imageCorrupt" || category === "imagesUnsupported",
      shrinkImages: category === "imageTooLarge",
      fewerImages: category === "imageCount",
    },
  };
}

/** Resolve canonical effect metadata. Missing metadata fails closed. */
export function resolveToolEffect(
  tool: ToolDefinition | undefined,
  args: Record<string, unknown> = {},
): ToolEffect {
  if (!tool?.effect) return UNKNOWN_EFFECT;
  return typeof tool.effect === "function" ? tool.effect(args) : tool.effect;
}

export function isRetryableEffect(effect: ToolEffect): boolean {
  if (effect.class === "read-only" || effect.class === "idempotent-mutation") return true;
  return effect.class === "keyed-mutation" &&
    typeof effect.operationKey === "string" && effect.operationKey.trim().length > 0;
}

/** Whether replaying this exact tool call is safe after an ambiguous failure. */
export function isRetryableTool(
  tool: ToolDefinition | undefined,
  args: Record<string, unknown> = {},
): boolean {
  return isRetryableEffect(resolveToolEffect(tool, args));
}

/**
 * Should this error be retried? Combines per-tool eligibility (when a
 * tool is supplied) with the error's category. Without a tool the
 * decision is category-only (provider/transport callers).
 */
export function isRetryable(
  error: unknown,
  opts?: { effect?: ToolEffect; tool?: ToolDefinition; args?: Record<string, unknown>; attempt?: number },
): boolean {
  if (opts?.effect && !isRetryableEffect(opts.effect)) return false;
  if (opts?.tool && !isRetryableTool(opts.tool, opts.args)) return false;
  if (error instanceof RetryableToolResultError) return true;
  return RETRYABLE_CATEGORIES.has(classify(error));
}

export class RetryableToolResultError extends Error {
  readonly result: ToolResult;

  constructor(result: ToolResult) {
    super(typeof result.content === "string" ? result.content : "Transient tool result");
    this.name = "RetryableToolResultError";
    this.result = result;
  }
}

/** Convert only recognized transient error results into the retry loop's signal. */
export function retrySignalForToolResult(
  result: ToolResult,
  effect: ToolEffect,
): RetryableToolResultError | null {
  if (!result.isError || !isRetryableEffect(effect)) return null;
  const status = typeof result.metadata?.status === "number" ? result.metadata.status : undefined;
  const message = typeof result.content === "string" ? result.content : String(result.content ?? "");
  if (!RETRYABLE_CATEGORIES.has(classify({ message, status }))) return null;
  return new RetryableToolResultError(result);
}

/**
 * Backoff before the next attempt. `attempt` is 1-based (the attempt that
 * just failed). Exponential base-1000 with ±500ms jitter; rate-limit and
 * overload errors get a higher ceiling since the server is asking us to wait.
 */
export function backoffMs(attempt: number, category?: ErrorCategory): number {
  const exp = 1000 * Math.pow(2, Math.max(0, attempt - 1));
  const jitter = Math.random() * 500;
  const cap = category === "rateLimit" || category === "overload" ? 16_000 : 8_000;
  return Math.min(exp + jitter, cap);
}
