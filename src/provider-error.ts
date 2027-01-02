// What a provider said about a request it refused: the HTTP status, how long
// it asked the caller to wait, and its short error code. One reader for every
// model transport (provider-error-shape.test.ts lists them), written so any
// other HTTP client that meets a 429 (an MCP server over HTTP, a chat
// platform's REST API) can use the same one.
//
// Classifying the failure stays in resilience-policy.ts; this module only
// reads the reply, or, when there was none, whether the connection was
// refused on this machine. Everything it returns is a number, a flag or a
// short identifier, never a body or a header's free text (a 429's rate-limit
// summary keeps only status words, numbers and times), so nothing a secret
// could ride in leaves here.

import { isLoopbackAddress } from "./security/layer/ip-classification.js";
import { maskErrorText } from "./security/secrets/index.js";

export interface ProviderErrorFields {
  /** The HTTP status of the reply that failed the request. */
  statusCode?: number;
  /** How long the provider asked the caller to wait before trying again, in ms. */
  retryAfterMs?: number;
  /** The provider's own error code ("rate_limit_error", "RESOURCE_EXHAUSTED"). */
  providerCode?: string;
  /** No reply at all: the connection was refused at a loopback address
   *  (localhost, 127.0.0.0/8, ::1), so nothing is listening on this machine,
   *  a local runtime that is not running (connectionRefusedOnLoopback). */
  refusedOnLoopback?: boolean;
  /** No reply either, from anywhere else: the connection was never made (the
   *  name did not resolve, the host refused or did not answer the connect).
   *  Never set beside refusedOnLoopback. */
  unreachable?: boolean;
  /** Set beside unreachable when nothing at all answered: the name did not
   *  resolve, there is no route, or the connect went unanswered. That is the
   *  connection itself being down, which the recovery ladder waits out for
   *  hours; a host that refused is there, so its service is what is down. */
  connectionDown?: boolean;
  /** On a 429, which limit the provider says was hit, from its rate-limit
   *  headers (rateLimitSummary): "unified-5h-status=rejected unified-5h-reset=...".
   *  Logged by the recovery ladder, so a refusal can be traced to its limit. */
  rateLimit?: string;
}

/** A fetch `Headers`, or a plain record of header names to values. */
export type HeaderSource =
  | Headers
  | Record<string, string | string[] | number | null | undefined>
  | null
  | undefined;

/** A provider's error code, as opposed to a sentence or a body. */
const CODE_SHAPE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** A bare number above this is a Unix time in seconds, not a wait. */
const EPOCH_SECONDS_FLOOR = 1e9;
/** A bare number above this is a Unix time in milliseconds (1e12 ms is 2001;
 *  1e12 s is 30,000 years away). */
const EPOCH_MS_FLOOR = 1e12;
/** The longest wait believed: a day. A longer one is a misread clock or unit. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/** A computed wait, or undefined when it cannot be one: negative (a time
 *  already past), not finite, or longer than a day. */
function plausibleWait(ms: number | undefined): number | undefined {
  return ms === undefined || !Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS ? undefined : ms;
}

function headerOf(headers: HeaderSource, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || value === null || value === undefined) continue;
    return Array.isArray(value) ? value[0] : String(value);
  }
  return undefined;
}

function headerNames(headers: HeaderSource): string[] {
  if (!headers) return [];
  if (typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function") {
    const names: string[] = [];
    (headers as Headers).forEach((_value, key) => names.push(key.toLowerCase()));
    return names;
  }
  return Object.keys(headers).map((k) => k.toLowerCase());
}

/** A Go-style duration ("6m0s", "1.5s", "20ms", "1h2m"), as OpenAI's
 *  x-ratelimit-reset-* headers write it. */
function durationMs(value: string): number | undefined {
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(value);
  if (!m || value === "") return undefined;
  const [, h, min, s, ms] = m.map((p) => (p === undefined ? 0 : Number(p)));
  return ((h * 60 + min) * 60 + s) * 1000 + ms;
}

/** A wait as read, before the one-day cap: undefined only when it cannot be a
 *  wait at all (a time already past, or not a number). The cap is applied once,
 *  to the wait that wins (parseRetryAfter), so a spent limit that resets in
 *  days is compared as days, not dropped in favour of a shorter one. */
function readWait(ms: number): number | undefined {
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/**
 * One header value as a wait in ms: seconds ("7", "1.5"), a Unix time in
 * seconds or in milliseconds, a duration ("6m0s"), or a date (an HTTP-date as
 * Retry-After writes it, or RFC 3339 as anthropic-ratelimit-*-reset does).
 * A time already past is undefined; the one-day cap comes later.
 */
function waitOf(raw: string, now: number): number | undefined {
  const value = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const n = Number(value);
    if (n > EPOCH_MS_FLOOR) return readWait(n - now);
    return readWait(n > EPOCH_SECONDS_FLOOR ? n * 1000 - now : n * 1000);
  }
  const duration = durationMs(value);
  if (duration !== undefined) return readWait(duration);
  if (!/^[A-Za-z]{3},\s|^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  return readWait(Date.parse(value) - now);
}

/** The later of two waits, either of which may be unknown. */
function later(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.max(a, b);
}

/** A unified limit's reset, only when its matching `-status` is "rejected". */
function rejectedReset(headers: HeaderSource, resetName: string, now: number): number | undefined {
  if (headerOf(headers, resetName.replace(/-reset$/, "-status"))?.trim() !== "rejected") return undefined;
  const value = headerOf(headers, resetName);
  return value === undefined ? undefined : waitOf(value, now);
}

/**
 * The wait Anthropic's unified (subscription) limits give: the overall
 * `anthropic-ratelimit-unified-reset` and each window's
 * `anthropic-ratelimit-unified-<window>-reset`, each counted only when
 * rejected. A rejected window names the limit that is spent, so its reset wins
 * over the overall one; when several windows are spent the latest decides.
 * Overage is not a usage window: its reset is not when the user can resume.
 */
function unifiedResetWait(headers: HeaderSource, now: number): number | undefined {
  let windows: number | undefined;
  for (const name of headerNames(headers)) {
    if (/^anthropic-ratelimit-unified-(?!overage-).+-reset$/.test(name)) windows = later(windows, rejectedReset(headers, name, now));
  }
  return windows ?? rejectedReset(headers, "anthropic-ratelimit-unified-reset", now);
}

/**
 * The wait the rate-limit reset headers give, for the limits that are spent.
 * Providers send these on every reply, so a reset only counts when its
 * matching `-remaining` header is explicitly "0" (Anthropic's unified limits
 * say it with `-status` instead, unifiedResetWait). The latest spent limit
 * decides.
 */
function resetWait(headers: HeaderSource, now: number): number | undefined {
  let wait = unifiedResetWait(headers, now);
  for (const name of headerNames(headers)) {
    if (!/^anthropic-ratelimit-(?!unified-).+-reset$|^x-ratelimit-reset(?:-.+)?$/.test(name)) continue;
    if (headerOf(headers, name.replace("reset", "remaining"))?.trim() !== "0") continue;
    const value = headerOf(headers, name);
    wait = later(wait, value === undefined ? undefined : waitOf(value, now));
  }
  return wait;
}

const UNIT_MS: Record<string, number> = { ms: 1, millisecond: 1, milliseconds: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000 };

/** The wait a provider wrote in its message: "retry after 7s", "Please try
 *  again in 1.5s", or Google's RetryInfo `"retryDelay": "7s"` in the body. */
function messageWait(message: string): number | undefined {
  const said = /\b(?:retry|try again)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/i.exec(message);
  if (said) return Number(said[1]) * UNIT_MS[said[2].toLowerCase()];
  const retryInfo = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return retryInfo ? Number(retryInfo[1]) * 1000 : undefined;
}

/**
 * Codex's (the ChatGPT backend's) 429 body says when a spent usage limit
 * resets: `{"error":{"type":"usage_limit_reached","resets_in_seconds":N}}`.
 * Only this body field is read for Codex: no reset header of its own
 * (`x-codex-*`) is named anywhere in this repo or its dependencies, so there
 * is no header name to read with any confidence.
 */
function bodyResetWait(body: string): number | undefined {
  if (!body.trimStart().startsWith("{")) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return undefined; } // not JSON: messageWait still reads it as text
  const error = parsed && typeof parsed === "object" ? (parsed as { error?: unknown }).error : undefined;
  const seconds = error && typeof error === "object" ? (error as { resets_in_seconds?: unknown }).resets_in_seconds : undefined;
  return typeof seconds === "number" ? readWait(seconds * 1000) : undefined;
}

/**
 * How long the provider asked the caller to wait, in whole ms, or undefined
 * when it did not say (or said a wait that cannot be one: past, or over a
 * day). Read in this order: `retry-after-ms`, `Retry-After` (seconds or an
 * HTTP-date), then, on a 429 only, the rate-limit reset headers
 * (`anthropic-ratelimit-*-reset`, `x-ratelimit-reset-*`) and Codex's
 * `resets_in_seconds` body field, then the message. Reset headers ride every
 * reply, so a 503 or 529 must not inherit a window's reset.
 */
export function parseRetryAfter(source: { status?: number; headers?: HeaderSource; message?: string }, now = Date.now()): number | undefined {
  const { status, headers, message } = source;
  const exactMs = headerOf(headers, "retry-after-ms")?.trim();
  const retryAfter = headerOf(headers, "retry-after");
  const rateLimited = status === 429;
  const fromHeaders =
    (exactMs !== undefined && /^\d+(?:\.\d+)?$/.test(exactMs) ? readWait(Number(exactMs)) : undefined)
    ?? (retryAfter !== undefined ? waitOf(retryAfter, now) : undefined)
    ?? (rateLimited ? resetWait(headers, now) : undefined)
    ?? (rateLimited && message ? bodyResetWait(message) : undefined);
  const wait = plausibleWait(fromHeaders ?? (message ? messageWait(message) : undefined));
  return wait === undefined ? undefined : Math.round(wait);
}

/**
 * The provider's error code from an error body (JSON text or parsed):
 * `error.code`, else `error.type` (Anthropic's "overloaded_error"), else
 * `error.status` (Google's "RESOURCE_EXHAUSTED"). Undefined when the body has
 * no `error` object or none of those is an identifier.
 */
export function providerErrorCode(body: unknown): string | undefined {
  let parsed = body;
  if (typeof body === "string") {
    try { parsed = JSON.parse(body); } catch { return undefined; }
  }
  const error = parsed && typeof parsed === "object" ? (parsed as { error?: unknown }).error : undefined;
  if (!error || typeof error !== "object") return undefined;
  for (const key of ["code", "type", "status"]) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === "string" && CODE_SHAPE.test(value)) return value;
  }
  return undefined;
}

/** Only the fields that are set, so a spread adds no undefined keys. */
function setFields(fields: ProviderErrorFields): ProviderErrorFields {
  const out: ProviderErrorFields = {};
  if (typeof fields.statusCode === "number") out.statusCode = fields.statusCode;
  if (typeof fields.retryAfterMs === "number") out.retryAfterMs = fields.retryAfterMs;
  if (typeof fields.providerCode === "string" && CODE_SHAPE.test(fields.providerCode)) out.providerCode = fields.providerCode;
  if (fields.refusedOnLoopback === true) out.refusedOnLoopback = true;
  else if (fields.unreachable === true) {
    out.unreachable = true;
    if (fields.connectionDown === true) out.connectionDown = true;
  }
  if (typeof fields.rateLimit === "string" && fields.rateLimit) out.rateLimit = fields.rateLimit.slice(0, RATE_LIMIT_SUMMARY_MAX);
  return out;
}

/** localhost, or a loopback address (127.0.0.0/8, ::1), bracketed or not. */
export function isThisMachine(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || isLoopbackAddress(h);
}

/** A refusal as text says it: Node's "connect ECONNREFUSED 127.0.0.1:11434",
 *  Go's "dial tcp [::1]:11434: connect: connection refused". */
const REFUSED_PHRASE = /\beconnrefused\b|\bconnect(?:ion)?:? (?:connection )?refused\b/i;
/** A loopback host named in that text, alone or before a port or a path. */
const LOOPBACK_IN_TEXT = /(?<![\w.:-])(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|::1)(?=$|[:/\s)\],'"])/i;

/**
 * Whether a failed call never reached a server because nothing listens at a
 * loopback address: a local runtime (Ollama, LM Studio, a local proxy) that is
 * not running. Read from the flag a transport carried (`refusedOnLoopback`),
 * a socket error's `code` and `address`, or the refusal's text, down the
 * error's `cause` chain and through an AggregateError's `errors` (fetch to
 * "localhost" tries ::1 and 127.0.0.1 and reports both). A refusal at any
 * other address is a remote host, not this machine.
 */
export function connectionRefusedOnLoopback(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const e = error as { refusedOnLoopback?: unknown; code?: unknown; address?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (e.refusedOnLoopback === true) return true;
  if (e.code === "ECONNREFUSED" && typeof e.address === "string") return isThisMachine(e.address);
  if (typeof e.message === "string" && REFUSED_PHRASE.test(e.message) && LOOPBACK_IN_TEXT.test(e.message)) return true;
  const nested = [e.cause, ...(Array.isArray(e.errors) ? e.errors : [])];
  return nested.some((inner) => connectionRefusedOnLoopback(inner, depth + 1));
}

/** The codes of a connection that was never made: Node's, and undici's. A
 *  connection that dropped later (ECONNRESET, UND_ERR_SOCKET) had reached it. */
const NEVER_CONNECTED: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT",
]);

interface SocketFacts { unreachable?: unknown; code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown }

/** Whether `test` holds for an error or anything down its causes: an SDK says
 *  only "Connection error." itself. */
function anyCause(error: unknown, test: (e: SocketFacts) => boolean, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const e = error as SocketFacts;
  return test(e) || [e.cause, ...(Array.isArray(e.errors) ? e.errors : [])].some((inner) => anyCause(inner, test, depth + 1));
}

/** Whether a failed call never reached a server, by the socket error's code. */
function neverConnected(error: unknown): boolean {
  return anyCause(error, (e) => e.unreachable === true || NEVER_CONNECTED.has(e.code) || (e.code === "ETIMEDOUT" && e.syscall === "connect"));
}

/** Whether, of a call that never connected, some address refused it: a host
 *  that is there to refuse was reached over a connection that works. */
function wasRefused(error: unknown): boolean {
  return anyCause(error, (e) => e.code === "ECONNREFUSED");
}

/** A rate-limit header (Anthropic's, OpenAI's and the OpenAI-compatible ones', Retry-After). */
const RATE_LIMIT_HEADER = /^(?:anthropic-ratelimit-|x-ratelimit-|retry-after)/;
/** A value kept in the summary: a status word, a number or a time. Anything
 *  else is left out, so no free text leaves this module. */
const RATE_LIMIT_VALUE = /^[A-Za-z0-9_.:+-]{1,40}$/;
const RATE_LIMIT_SUMMARY_MAX = 600;

/**
 * On a 429, the rate-limit headers as one line ("unified-5h-status=rejected
 * unified-5h-reset=1797400000 retry-after=3600"), the vendor prefix dropped:
 * which limit was spent and when it resets. Without it, a night of refusals
 * on the owner's subscription could not be traced to a limit (pc-lights,
 * 2026-12-07). Undefined for any other status, or when there are none.
 */
export function rateLimitSummary(status: number | undefined, headers: HeaderSource): string | undefined {
  if (status !== 429) return undefined;
  const parts: string[] = [];
  for (const name of headerNames(headers).sort()) {
    if (!RATE_LIMIT_HEADER.test(name)) continue;
    const value = headerOf(headers, name)?.trim();
    if (value && RATE_LIMIT_VALUE.test(value)) parts.push(`${name.replace(/^anthropic-ratelimit-|^x-ratelimit-/, "")}=${value}`);
  }
  return parts.length ? parts.join(" ").slice(0, RATE_LIMIT_SUMMARY_MAX) : undefined;
}

/** A refusal as a caller may use it. The raw body is not here on purpose:
 *  masking can break its JSON, and unmasked it must not be shown. */
export interface RefusalBody {
  /** The whole body, credentials masked: for an error, a log line, a tool's result. */
  text: string;
  /** The provider's own sentence, masked, when the body is JSON that has one. */
  message?: string;
  /** What the reply said about the refusal, read from the raw body. */
  fields: ProviderErrorFields & { statusCode: number };
  /** The code of a sign-in server's refusal (RFC 6749's `error`, or the object form's code), read from the raw body. */
  oauthCode?: string;
  /** Whether the raw body says something, for code that acts on its words. */
  says(pattern: RegExp): boolean;
}

/** A sign-in provider did not renew a token. The message is masked; what the answer
 *  means is read from its status and code (auth/renewal-outcome.ts). */
export class RefreshRefusedError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(message: string, body: Pick<RefusalBody, "fields" | "oauthCode">) {
    super(message);
    this.name = "RefreshRefusedError";
    this.status = body.fields.statusCode;
    this.code = body.oauthCode;
  }
}

/**
 * Read the body of a reply that refused a request: the one way provider-calling
 * code does (provider-error-body.test.ts). It can quote the request it refused,
 * key included, so it is masked here, whole, before any caller cuts it, and
 * after the fields were read from it. "" when it cannot be read. `sent`: secrets
 * of the request with no shape to know them by (a sign-in's code), taken out as
 * they were sent.
 */
export async function readErrorBody(res: { status: number; headers: HeaderSource; text(): Promise<string> }, sent: readonly string[] = []): Promise<RefusalBody> {
  const raw = await res.text().catch(() => "");
  const message = refusalMessage(raw);
  const mask = (text: string): string => maskErrorText(withoutSent(text, sent));
  const oauthCode = oauthErrorCode(raw);
  return {
    ...(oauthCode ? { oauthCode } : {}),
    text: mask(raw),
    ...(message ? { message: mask(message) } : {}),
    fields: providerErrorFields(res.status, res.headers, raw),
    says: (pattern) => pattern.test(raw),
  };
}

/** `text` without the values in `sent`, as they are or as a form or JSON writes them. */
function withoutSent(text: string, sent: readonly string[]): string {
  const forms = sent.flatMap((value) => [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2), JSON.stringify(value).slice(1, -1)]);
  return forms.filter(Boolean).reduce((out, form) => out.replaceAll(form, "[removed]"), text);
}

function oauthErrorCode(raw: string): string | undefined {
  let error: unknown;
  try { error = (JSON.parse(raw) as { error?: unknown } | null)?.error; } catch { return undefined; }
  return typeof error === "string" && CODE_SHAPE.test(error) ? error : providerErrorCode(raw);
}

function refusalMessage(raw: string): string | undefined {
  let error: unknown;
  try { error = (JSON.parse(raw) as { error?: unknown } | null)?.error; } catch { return undefined; }
  if (typeof error === "string") return error;
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" ? message : undefined;
}

/** The fields of a reply that failed: its status, headers and body text. */
export function providerErrorFields(status: number, headers: HeaderSource, body: string, now = Date.now()): ProviderErrorFields & { statusCode: number } {
  return {
    ...setFields({ retryAfterMs: parseRetryAfter({ status, headers, message: body }, now), providerCode: providerErrorCode(body), rateLimit: rateLimitSummary(status, headers) }),
    statusCode: status,
  };
}

/** The fields an error event already carries, for the layer that re-emits it. */
export function carriedErrorFields(event: ProviderErrorFields): ProviderErrorFields {
  return setFields(event);
}

/**
 * The fields of a thrown error: a ProviderHttpError's own, or the `status`,
 * `headers` and `code` an HTTP client's error carries (the OpenAI SDK's
 * APIError has all three). A `code` is the provider's only beside an HTTP
 * status: a Node system error's "ECONNRESET" is the socket's, not a reply's.
 * With no reply, whether the connection was refused on this machine, or never
 * made elsewhere (and then whether anything answered at all).
 */
export function providerErrorFieldsOf(error: unknown, now = Date.now()): ProviderErrorFields {
  if (!error || typeof error !== "object") return {};
  const e = error as Record<string, unknown>;
  const message = typeof e.message === "string" ? e.message : undefined;
  const status = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : undefined;
  return setFields({
    statusCode: status,
    retryAfterMs: typeof e.retryAfterMs === "number" ? e.retryAfterMs : parseRetryAfter({ status, headers: e.headers as HeaderSource, message }, now),
    providerCode: typeof e.providerCode === "string" ? e.providerCode
      : typeof e.code === "string" && status !== undefined ? e.code
        : error instanceof Error && typeof e.type === "string" && status !== undefined ? e.type : undefined,
    refusedOnLoopback: status === undefined && connectionRefusedOnLoopback(error),
    unreachable: status === undefined && neverConnected(error),
    connectionDown: !wasRefused(error),
    rateLimit: typeof e.rateLimit === "string" ? e.rateLimit : rateLimitSummary(status, e.headers as HeaderSource),
  });
}

/** A provider reply that failed the request, thrown by a client that reports
 *  failures by throwing (codex-client/fetch-once.ts). */
export class ProviderHttpError extends Error implements ProviderErrorFields {
  readonly statusCode: number;
  readonly retryAfterMs?: number;
  readonly providerCode?: string;
  readonly rateLimit?: string;

  constructor(message: string, fields: ProviderErrorFields & { statusCode: number }) {
    super(message);
    this.name = "ProviderHttpError";
    this.statusCode = fields.statusCode;
    if (fields.retryAfterMs !== undefined) this.retryAfterMs = fields.retryAfterMs;
    if (fields.providerCode !== undefined) this.providerCode = fields.providerCode;
    if (fields.rateLimit !== undefined) this.rateLimit = fields.rateLimit;
  }
}
