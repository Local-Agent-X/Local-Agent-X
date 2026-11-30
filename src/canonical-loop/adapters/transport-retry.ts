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
 *
 * Re-issuing a failed LLM request is idempotent — it has no machine
 * side-effects (unlike a `bash`/`edit` retry), so this is the one retry the
 * per-turn path was missing.
 */
import { classify, classifyProviderError, isRetryable, backoffMs, type ErrorCategory } from "../../resilience-policy.js";
import { createLogger } from "../../logger.js";
import { providerErrorFieldsOf, type ProviderErrorFields } from "../../provider-error.js";
import type { AdapterReport } from "../adapter-contract.js";
import type { TransportRetryNotice } from "./anthropic/types.js";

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

/** A provider wait too long to sit out inside the call (invariant 4). */
function waitsPastTheCall(retryAfterMs: number | undefined): boolean {
  return retryAfterMs !== undefined && retryAfterMs > IN_CALL_WAIT_CAP_MS;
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

  for (let attempt = 1; ; attempt++) {
    let emittedContent = false;
    let retry: { category: ErrorCategory; reason: string; retryAfterMs?: number } | null = null;

    try {
      for await (const ev of makeStream()) {
        if (ev.type === "error") {
          const e = ev as unknown as ErrorLike;
          const verdict = classifyProviderError(e);
          const canRetry = !emittedContent && attempt < MAX_TRANSPORT_ATTEMPTS && !aborted()
            && errorEventIsRetryable(e) && !waitsPastTheCall(verdict.retryAfterMs);
          if (canRetry) {
            retry = { category: verdict.category, reason: e.message ?? e.code ?? "error", retryAfterMs: verdict.retryAfterMs };
            break; // abandon this stream (incl. its trailing `done`) and retry
          }
          yield ev; // terminal: forward and let the consumer record firstError
          continue;
        }
        // Any non-error, non-done event is committed output → no retry past here.
        if (ev.type !== "done") emittedContent = true;
        yield ev;
      }
    } catch (e) {
      // Some transports throw instead of yielding an error event.
      const retryAfterMs = providerErrorFieldsOf(e).retryAfterMs;
      const canRetry = !emittedContent && attempt < MAX_TRANSPORT_ATTEMPTS && !aborted()
        && isRetryable(e) && !waitsPastTheCall(retryAfterMs);
      if (!canRetry) throw e;
      retry = { category: classify(e), reason: (e as Error)?.message ?? String(e), retryAfterMs };
    }

    if (!retry) return; // clean completion, or a forwarded terminal error

    const wait = Math.max(backoffMs(attempt, retry.category), retry.retryAfterMs ?? 0);
    logger.warn(
      `[${opts.label}] transient provider failure (${retry.category}) attempt ${attempt}/${MAX_TRANSPORT_ATTEMPTS}; retrying in ${Math.round(wait)}ms — ${retry.reason.slice(0, 120)}`,
    );
    yield { type: "retry_notice", attempt: attempt + 1, of: MAX_TRANSPORT_ATTEMPTS, waitMs: Math.round(wait), reason: retry.category };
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
  const { attempt, of, waitMs, reason } = ev as TransportRetryNotice;
  report({ kind: "retry_notice", attempt, of, waitMs, reason });
  return true;
}
