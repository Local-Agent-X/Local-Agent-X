// The clock a canonicalFetch runs under (src/tools/web-egress.ts).
//
// Two shapes. Without an idle timeout it is the one deadline every caller has
// always had: AbortSignal.timeout over the whole request, body included.
// With one, a streamed response (server-sent events, a Streamable HTTP MCP
// session) is not killed at that deadline just for staying open: the timeout
// covers connecting and the response headers (every redirect hop included),
// and after that the request lives while data keeps coming — the idle timer
// restarts each time the caller reads a chunk, and fires only when no chunk
// has been read for the idle timeout. Either deadline aborts with a
// TimeoutError, as AbortSignal.timeout does, so a caller that tells timeouts
// apart by name reads both alike. Every timer is cleared when the body ends,
// is cancelled, errors, or the request is aborted.

import { ReadableStream, type ReadableStreamReadResult } from "node:stream/web";

export interface FetchDeadline {
  /** The signal the fetch runs under (the caller's own abort included). */
  readonly signal: AbortSignal;
  /** The final response's headers are in. Returns the body the caller reads,
   *  with the idle timer on it, or null when the response is kept as is (no
   *  idle timeout, or no body). */
  watchBody(body: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> | null;
  /** The request failed before a response: stop the clock. */
  cancel(): void;
}

function timeoutError(message: string): DOMException {
  return new DOMException(message, "TimeoutError");
}

/** The whole-request deadline, exactly as canonicalFetch always built it. */
function wholeRequestDeadline(timeoutMs: number, callerSignal: AbortSignal | undefined): FetchDeadline {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout,
    watchBody: () => null,
    cancel: () => {},
  };
}

/** Headers by `timeoutMs`, then a chunk read at least every `idleTimeoutMs`. */
function idleDeadline(timeoutMs: number, idleTimeoutMs: number, callerSignal: AbortSignal | undefined): FetchDeadline {
  const ctl = new AbortController();
  const signal = callerSignal ? AbortSignal.any([callerSignal, ctl.signal]) : ctl.signal;
  // Unref'd like AbortSignal.timeout's: a dropped response never holds the process open.
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => ctl.abort(timeoutError(`No response headers within ${timeoutMs}ms`)), timeoutMs).unref();
  const stop = (): void => {
    clearTimeout(timer);
    timer = undefined;
    signal.removeEventListener("abort", stop);
  };
  signal.addEventListener("abort", stop, { once: true });
  const restartIdle = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => ctl.abort(timeoutError(`No data for ${idleTimeoutMs}ms`)), idleTimeoutMs).unref();
  };
  return {
    signal,
    watchBody(body) {
      if (!body || signal.aborted) { stop(); return null; }
      const reader = body.getReader();
      restartIdle();
      // highWaterMark 0: pull runs only when the caller reads, so the timer
      // measures the caller's reads, not undici's buffering ahead of them.
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try { chunk = await reader.read(); } catch (e) { stop(); throw e; }
          if (chunk.done) { stop(); controller.close(); return; }
          restartIdle();
          controller.enqueue(chunk.value);
        },
        cancel(reason) {
          stop();
          return reader.cancel(reason);
        },
      }, { highWaterMark: 0 });
    },
    cancel: stop,
  };
}

/** The clock for one canonicalFetch: the whole-request deadline, or, with
 *  `idleTimeoutMs`, a headers deadline then a body idle timer. */
export function fetchDeadline(timeoutMs: number, idleTimeoutMs: number | undefined, callerSignal?: AbortSignal): FetchDeadline {
  if (idleTimeoutMs !== undefined && !(Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0)) {
    throw new RangeError(`idleTimeoutMs must be a positive number of ms, got ${idleTimeoutMs}`);
  }
  return idleTimeoutMs === undefined
    ? wholeRequestDeadline(timeoutMs, callerSignal)
    : idleDeadline(timeoutMs, idleTimeoutMs, callerSignal);
}
