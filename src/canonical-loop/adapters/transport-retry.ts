/**
 * Content-safe provider retry — the missing resilience seam on the per-turn
 * model call.
 *
 * This is the one in-call retry for a provider request. Every provider
 * transport (anthropic / openai-compat / codex / gemini) yields an `error`
 * TransportEvent on a 429 / 5xx / network drop and then `done`, with
 * `retryable: false`, and makes a single HTTP attempt (the OpenAI SDK's own
 * retries are off, providers/adapters/openai-http.ts). The adapter forwards
 * that flag on its error report, and a `retryable: true` report re-queues the
 * whole op (turn-loop/reported-adapter-recovery.ts), so a transport that said
 * true was retried here AND re-queued by the worker on top. Without this
 * wrapper the loop turns the error into `terminalReason:"error"` → op
 * `failed`: one transient blip kills the turn.
 *
 * `withTransportRetry` wraps a transport stream factory and re-issues the
 * request on transient failures, with three invariants that make it safe:
 *
 *   1. CONTENT-SAFE — it retries ONLY while no content (text / tool_call /
 *      thinking) has been yielded yet. Once the consumer has seen output, a
 *      failure is surfaced, never retried, so streamed text is never
 *      double-emitted. This mirrors how the official provider SDKs retry the
 *      initial request but never a partially-consumed stream body.
 *   2. TRANSIENT-ONLY — retryability + backoff come from `resilience-policy`
 *      (the existing single seam): network / timeout / rateLimit / overload
 *      retry; auth / model / tool / contentFilter do not (retrying won't help).
 *      A `retryable: false` is not authoritative, so the error message is
 *      classified; an explicit `true` is taken as is.
 *   3. BOUNDED + ABORTABLE — at most MAX_TRANSPORT_ATTEMPTS total tries, and
 *      both the retry decision and the backoff sleep bail the moment the turn
 *      is aborted (user cancel / inject), so a cancelled turn never sits in
 *      backoff.
 *   4. HONORS THE PROVIDER'S WAIT — a refusal that says when to come back
 *      (Retry-After, a rate-limit reset; provider-error.ts) waits at least
 *      that long. A wait longer than IN_CALL_WAIT_CAP_MS is not sat out
 *      inside the call: the error is surfaced with its `retryAfterMs` for the
 *      turn loop's recovery to act on, which outlives one model call.
 *   5. SAYS SO — before each re-send it yields a `retry_notice` (attempt, of,
 *      wait, category). It is not content: it never counts as output for
 *      invariant 1, and the adapter forwards it as a status report.
 *   6. REPAIRS ONCE — a refusal caused by the request's own images (too
 *      large, too many, unreadable, a model that takes none; the verdict's
 *      image hints) is not transient, but changing the request fixes it. With
 *      a `repair` the adapter changes the request in place (image-repair/),
 *      at most once per call and before any content, and it is sent again
 *      at once to the same model, with a notice carrying what changed. That
 *      send is one more than the transient budget, never one of it.
 *   7. A CLOSED STREAM IS A DROP — a stream that ends before sending anything
 *      or saying why (no content, no error, no stop reason) is retried like a
 *      network drop. ChatGPT sent two in a row and the turn ended on "the
 *      sign-in expired" when the next message worked (2026-12-03). Out of
 *      tries, its `done` carries STREAM_CLOSED_STOP whichever provider sent it.
 *   8. MASKS CREDENTIALS — a provider or proxy can quote the request it
 *      refused, key included, and the error goes on to the log, the op's
 *      record and the user. Every provider's errors leave through here, so
 *      this is where their text is masked, reported or thrown; a transport
 *      passes the provider's words on as sent.
 *
 * Re-issuing a failed LLM request is idempotent — it has no machine
 * side-effects (unlike a `bash`/`edit` retry), so this is the one retry the
 * per-turn path was missing.
 */
import { classify, classifyProviderError, isRetryable, backoffMs, type ErrorCategory, type ProviderErrorVerdict } from "../../resilience-policy.js";
import { createLogger } from "../../logger.js";
import { providerErrorFieldsOf, type ProviderErrorFields } from "../../provider-error.js";
import { redactCredentials } from "../../security/secrets/index.js";
import type { AdapterReport } from "../adapter-contract.js";
import type { TransportRetryNotice } from "./anthropic/types.js";
import { STREAM_CLOSED_STOP } from "../../providers/adapter/types.js";

const logger = createLogger("canonical-loop.transport-retry");

/** Total attempts: 1 initial + up to 2 retries. */
const MAX_TRANSPORT_ATTEMPTS = 3;

/** The longest provider-asked wait sat out inside one model call. Longer, and
 *  the error is surfaced with its wait instead (invariant 4). */
const IN_CALL_WAIT_CAP_MS = 20_000;

/** An error event. `statusCode`, `retryAfterMs` and `providerCode` are what
 *  the provider's reply said, set by every transport where its wire has them
 *  (provider-error-shape.test.ts). classifyProviderError() reads all three
 *  (the wait tells a quota that lifts from a billing wall), and the backoff
 *  waits at least the provider's wait. */
interface ErrorLike extends ProviderErrorFields {
  type: string;
  message?: string;
  code?: string;
  retryable?: boolean;
}

export interface TransportRetryOpts {
  /** Provider label for logs, e.g. "anthropic". */
  label: string;
  /** Abort signal — stops retries and cuts the backoff sleep short. */
  signal?: AbortSignal;
  /** Secondary abort probe for transports that expose a flag, not a signal. */
  isAborted?: () => boolean;
  /** Backoff sleep — injectable so tests run without real timers. */
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Changes the request for a refusal its images caused (invariant 6). The
   *  stream factory must send the changed request from then on. */
  repair?: RequestRepair;
}

/**
 * Change the request so the provider takes it, for the refusal `verdict`
 * describes (`message`: the provider's words). Resolves to one sentence for
 * the user saying what changed, or null when nothing could.
 */
export type RequestRepair = (verdict: ProviderErrorVerdict, message: string) => Promise<string | null>;

/** A refusal the request's images caused: the verdict's image hints. */
function asksForRepair(verdict: ProviderErrorVerdict): boolean {
  return verdict.hints.stripImages || verdict.hints.shrinkImages || verdict.hints.fewerImages;
}

/**
 * Whether an error EVENT is worth retrying. Transports report
 * `retryable:false` even on 429/5xx, so a `false` is NOT authoritative — we
 * still classify the message. An explicit `true` is trusted as is.
 */
function errorEventIsRetryable(ev: ErrorLike): boolean {
  if (ev.retryable === true) return true;
  return classifyProviderError(ev).retryable;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(resolve, ms);
    if (typeof (t as { unref?: () => void }).unref === "function") {
      (t as { unref: () => void }).unref();
    }
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * A `done` that ends a stream which sent nothing: no stop reason from the
 * provider (Anthropic's and Gemini's transports leave it unset), or the
 * Responses and OpenAI-compatible streams' STREAM_CLOSED_STOP. Every
 * transport reaches this one test, so every provider gets invariant 7.
 */
function closedWithoutReply(ev: { type: string }): boolean {
  const stop = (ev as { stopReason?: string }).stopReason;
  return !stop || stop === STREAM_CLOSED_STOP;
}

/** A provider wait too long to sit out inside the call (invariant 4). */
function waitsPastTheCall(retryAfterMs: number | undefined): boolean {
  return retryAfterMs !== undefined && retryAfterMs > IN_CALL_WAIT_CAP_MS;
}

/** Invariant 8, for an error event. */
function maskedEvent<T extends { type: string }>(ev: T): T {
  const { message } = ev as unknown as ErrorLike;
  return message ? { ...ev, message: redactCredentials(message) } : ev;
}

/** Invariant 8, for a thrown error: the same one unless its text held a
 *  credential, then one with the masked text and the reply's fields. */
function maskedThrow(e: unknown, message: string): unknown {
  const masked = redactCredentials(message);
  return masked === message ? e : Object.assign(new Error(masked), providerErrorFieldsOf(e));
}

/**
 * Wrap a transport stream factory with bounded, content-safe retry. `makeStream`
 * MUST create a fresh stream per call (so each retry is a clean re-issue).
 * Yields the stream's own events, plus a `retry_notice` before each re-send.
 */
export async function* withTransportRetry<T extends { type: string }>(
  makeStream: () => AsyncIterable<T>,
  opts: TransportRetryOpts,
): AsyncIterable<T | TransportRetryNotice> {
  const delay = opts.delay ?? abortableDelay;
  const aborted = () => opts.signal?.aborted === true || opts.isAborted?.() === true;
  // Invariant 6: the repair is asked for once per call; a repair that changed
  // the request adds its own send to the budget.
  let repairAsked = false;
  let repairSends = 0;
  const repairFor = async (verdict: ProviderErrorVerdict, message: string, emittedContent: boolean): Promise<string | null> => {
    if (!opts.repair || repairAsked || emittedContent || aborted() || !asksForRepair(verdict)) return null;
    repairAsked = true;
    let summary: string | null;
    try {
      summary = await opts.repair(verdict, message);
    } catch (e) {
      // A repair that throws (the image library failed to load, say) changes
      // nothing: the provider's own refusal is what the caller sees, never
      // the repair's error. The category only; never the provider's words.
      logger.warn(`[${opts.label}] request repair failed for ${verdict.category} (${(e as Error)?.name ?? "error"}); the refusal goes through as sent`);
      return null;
    }
    if (summary) repairSends = 1;
    return summary;
  };

  for (let attempt = 1; ; attempt++) {
    let emittedContent = false;
    let forwardedError = false;
    let retry: { category: ErrorCategory; reason: string; retryAfterMs?: number; repair?: string } | null = null;

    try {
      for await (const ev of makeStream()) {
        if (ev.type === "done" && !emittedContent && !forwardedError && !aborted() && closedWithoutReply(ev)) {
          // Invariant 7: an empty, unterminated stream is a dropped connection.
          if (attempt < MAX_TRANSPORT_ATTEMPTS + repairSends) {
            retry = { category: "network", reason: "the stream closed before the provider replied" };
            break;
          }
          yield { ...ev, stopReason: STREAM_CLOSED_STOP };
          continue;
        }
        if (ev.type === "error") {
          const e = ev as unknown as ErrorLike;
          const verdict = classifyProviderError(e);
          const repair = await repairFor(verdict, e.message ?? e.code ?? "", emittedContent);
          if (repair) {
            retry = { category: verdict.category, reason: repair, repair };
            break; // abandon this stream and send the changed request
          }
          const canRetry = !emittedContent && attempt < MAX_TRANSPORT_ATTEMPTS + repairSends && !aborted()
            && errorEventIsRetryable(e) && !waitsPastTheCall(verdict.retryAfterMs);
          if (canRetry) {
            retry = { category: verdict.category, reason: e.message ?? e.code ?? "error", retryAfterMs: verdict.retryAfterMs };
            break; // abandon this stream (incl. its trailing `done`) and retry
          }
          forwardedError = true;
          yield maskedEvent(ev); // terminal: forward and let the consumer record firstError
          continue;
        }
        // Any non-error, non-done event is committed output → no retry past here.
        if (ev.type !== "done") emittedContent = true;
        yield ev;
      }
    } catch (e) {
      // Some transports throw instead of yielding an error event.
      const retryAfterMs = providerErrorFieldsOf(e).retryAfterMs;
      const message = (e as Error)?.message ?? String(e);
      const verdict = classifyProviderError({ ...providerErrorFieldsOf(e), message });
      const repair = await repairFor(verdict, message, emittedContent);
      const canRetry = !emittedContent && attempt < MAX_TRANSPORT_ATTEMPTS + repairSends && !aborted()
        && isRetryable(e) && !waitsPastTheCall(retryAfterMs);
      if (!repair && !canRetry) throw maskedThrow(e, message);
      retry = repair ? { category: verdict.category, reason: repair, repair } : { category: classify(e), reason: message, retryAfterMs };
    }

    if (!retry) return; // clean completion, or a forwarded terminal error

    if (retry.repair) {
      // Invariant 6: no wait, the request itself was the problem.
      yield { type: "retry_notice", attempt: attempt + 1, of: MAX_TRANSPORT_ATTEMPTS + repairSends, waitMs: 0, reason: retry.category, repair: retry.repair };
      if (aborted()) return;
      continue;
    }

    const wait = Math.max(backoffMs(attempt, retry.category), retry.retryAfterMs ?? 0);
    logger.warn(
      `[${opts.label}] transient provider failure (${retry.category}) attempt ${attempt}/${MAX_TRANSPORT_ATTEMPTS}; retrying in ${Math.round(wait)}ms — ${redactCredentials(retry.reason).slice(0, 120)}`,
    );
    yield { type: "retry_notice", attempt: attempt + 1, of: MAX_TRANSPORT_ATTEMPTS + repairSends, waitMs: Math.round(wait), reason: retry.category };
    await delay(wait, opts.signal);
    if (aborted()) return; // cancelled during backoff
  }
}

/**
 * The one forwarding of a `retry_notice` from the stream to the loop, for
 * every adapter call site: a `retry_notice` report, never text. Returns
 * whether `ev` was one, so the caller moves on to the next event.
 */
export function forwardRetryNotice(ev: { type: string }, report: (r: AdapterReport) => void): boolean {
  if (ev.type !== "retry_notice") return false;
  const { attempt, of, waitMs, reason, repair } = ev as TransportRetryNotice;
  report({ kind: "retry_notice", attempt, of, waitMs, reason, ...(repair ? { repair } : {}) });
  return true;
}
