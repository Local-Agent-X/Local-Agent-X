import { describe, it, expect } from "vitest";
import { forwardRetryNotice, withTransportRetry } from "./transport-retry.js";
import type { TransportRetryNotice } from "./anthropic/types.js";
import type { AdapterReport } from "../adapter-contract.js";
import { ProviderHttpError } from "../../provider-error.js";

// A minimal TransportEvent-shaped union for the test.
type Ev =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "done" }
  | { type: "error"; code: string; message: string; retryable?: boolean; statusCode?: number; retryAfterMs?: number; providerCode?: string };

/**
 * Build a stream factory that returns the i-th scripted episode on the i-th
 * call. Each episode is the full list of events for one attempt. Tracks how
 * many times the factory (i.e. a fresh provider request) was invoked.
 */
function scripted(episodes: Ev[][]) {
  let calls = 0;
  const factory = () => {
    const idx = Math.min(calls, episodes.length - 1);
    calls++;
    return (async function* () {
      for (const ev of episodes[idx]) yield ev;
    })();
  };
  return { factory, calls: () => calls };
}

async function collect(stream: AsyncIterable<Ev | TransportRetryNotice>): Promise<Array<Ev | TransportRetryNotice>> {
  const out: Array<Ev | TransportRetryNotice> = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

const noDelay = () => Promise.resolve();

/** The notice the seam yields before re-sending: try `attempt` of 3. Its wait
 *  is the jittered backoff unless a test pins it. */
const notice = (attempt: number, reason: string, waitMs: unknown = expect.any(Number)) =>
  ({ type: "retry_notice", attempt, of: 3, waitMs, reason });

describe("withTransportRetry", () => {
  it("retries a transient (overload) error then yields the successful stream", async () => {
    const { factory, calls } = scripted([
      [{ type: "error", code: "transport_error", message: "Overloaded (529)", retryable: false }],
      [{ type: "text", delta: "hello" }, { type: "done" }],
    ]);

    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));

    expect(calls()).toBe(2); // re-issued once
    expect(out).toEqual([notice(2, "overload"), { type: "text", delta: "hello" }, { type: "done" }]);
    // The first attempt's error event is swallowed — never forwarded.
    expect(out.some(e => e.type === "error")).toBe(false);
  });

  it("reads the status a transport attached, not only the wording", async () => {
    const { factory, calls } = scripted([
      [{ type: "error", code: "transport_error", message: "the runner stopped", statusCode: 503 }],
      [{ type: "text", delta: "ok" }, { type: "done" }],
    ]);
    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));
    expect(calls()).toBe(2);
    expect(out).toEqual([notice(2, "overload"), { type: "text", delta: "ok" }, { type: "done" }]);
  });

  it("reads a local server's 500 that could not parse the tool call by its wording, so it is not retried", async () => {
    const malformed: Ev = { type: "error", code: "transport_error", message: "500 failed to parse tool call arguments", statusCode: 500 };
    const { factory, calls } = scripted([[malformed, { type: "done" }]]);
    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));
    expect(calls()).toBe(1);
    expect(out).toEqual([malformed, { type: "done" }]);
  });

  it("retries a 429 rate-limit error", async () => {
    const { factory, calls } = scripted([
      [{ type: "error", code: "transport_error", message: "rate_limit_error: 429 too many requests" }],
      [{ type: "text", delta: "ok" }, { type: "done" }],
    ]);
    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));
    expect(calls()).toBe(2);
    expect(out).toEqual([notice(2, "rateLimit"), { type: "text", delta: "ok" }, { type: "done" }]);
  });

  // The same quota words are a limit that lifts when the provider says when,
  // and an account out of money when it does not: only the first is resent.
  it("retries a quota 429 that says when it resets, and not one that does not", async () => {
    const quota = "You exceeded your current quota, please check your plan and billing details.";
    const withReset = scripted([
      [{ type: "error", code: "http_429", message: quota, statusCode: 429, retryAfterMs: 17_000, providerCode: "RESOURCE_EXHAUSTED" }],
      [{ type: "text", delta: "ok" }, { type: "done" }],
    ]);
    await collect(withTransportRetry(withReset.factory, { label: "t", delay: noDelay }));
    expect(withReset.calls()).toBe(2);

    const wall: Ev = { type: "error", code: "http_429", message: quota, statusCode: 429, providerCode: "insufficient_quota" };
    const noReset = scripted([[wall, { type: "done" }]]);
    const out = await collect(withTransportRetry(noReset.factory, { label: "t", delay: noDelay }));
    expect(noReset.calls()).toBe(1);
    expect(out).toEqual([wall, { type: "done" }]);
  });

  it("does NOT retry once content has been emitted — surfaces the error instead", async () => {
    const { factory, calls } = scripted([
      [
        { type: "text", delta: "partial" },
        { type: "error", code: "transport_error", message: "Overloaded (529)" },
        { type: "done" },
      ],
    ]);

    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));

    expect(calls()).toBe(1); // no re-issue after partial text — would double-emit
    expect(out).toEqual([
      { type: "text", delta: "partial" },
      { type: "error", code: "transport_error", message: "Overloaded (529)" },
      { type: "done" },
    ]);
  });

  it("does NOT retry a non-transient (auth) error — forwards it immediately", async () => {
    const { factory, calls } = scripted([
      [{ type: "error", code: "auth", message: "invalid_api_key (401)" }, { type: "done" }],
    ]);

    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));

    expect(calls()).toBe(1);
    expect(out).toEqual([
      { type: "error", code: "auth", message: "invalid_api_key (401)" },
      { type: "done" },
    ]);
  });

  it("hard-caps total attempts at three then forwards the last error", async () => {
    const err: Ev = { type: "error", code: "transport_error", message: "network fetch failed" };
    const { factory, calls } = scripted([[err], [err], [err], [err]]);

    const out = await collect(
      withTransportRetry(factory, { label: "t", delay: noDelay }),
    );

    expect(calls()).toBe(3); // initial + 2 retries, no more
    // A notice before each re-send, then the final attempt's error is surfaced.
    expect(out).toEqual([notice(2, "network"), notice(3, "network"), err]);
  });

  it("does not retry when the turn is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const { factory, calls } = scripted([
      [{ type: "error", code: "transport_error", message: "Overloaded (529)" }],
      [{ type: "text", delta: "should-not-reach" }, { type: "done" }],
    ]);

    const out = await collect(
      withTransportRetry(factory, { label: "t", signal: ac.signal, delay: noDelay }),
    );

    expect(calls()).toBe(1);
    expect(out).toEqual([{ type: "error", code: "transport_error", message: "Overloaded (529)" }]);
  });

  it("re-throws a non-transient thrown exception without retrying", async () => {
    let calls = 0;
    const factory = () => {
      calls++;
      return (async function* (): AsyncGenerator<Ev> {
        throw new Error("invalid schema for tool argument");
      })();
    };
    await expect(collect(withTransportRetry(factory, { label: "t", delay: noDelay }))).rejects.toThrow(
      /invalid schema/,
    );
    expect(calls).toBe(1);
  });

  it("retries a transient thrown exception (econnreset) then succeeds", async () => {
    let calls = 0;
    const factory = () => {
      const n = calls++;
      return (async function* (): AsyncGenerator<Ev> {
        if (n === 0) throw new Error("read ECONNRESET");
        yield { type: "text", delta: "recovered" };
        yield { type: "done" };
      })();
    };
    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));
    expect(calls).toBe(2);
    expect(out).toEqual([notice(2, "network"), { type: "text", delta: "recovered" }, { type: "done" }]);
  });
});

describe("withTransportRetry and the provider's wait", () => {
  /** A delay that records each wait instead of sleeping: the injected clock. */
  function recordingDelay(log: unknown[]) {
    return async (ms: number) => { log.push({ waited: ms }); };
  }

  it("waits the provider's Retry-After of 5 s, not the shorter backoff", async () => {
    const log: unknown[] = [];
    const { factory, calls } = scripted([
      [{ type: "error", code: "http_429", message: "slow down", statusCode: 429, retryAfterMs: 5_000 }],
      [{ type: "text", delta: "ok" }, { type: "done" }],
    ]);
    for await (const ev of withTransportRetry(factory, { label: "t", delay: recordingDelay(log) })) log.push(ev);
    expect(calls()).toBe(2);
    // The notice says the wait it is about to take, then the wait is taken.
    expect(log).toEqual([notice(2, "rateLimit", 5_000), { waited: 5_000 }, { type: "text", delta: "ok" }, { type: "done" }]);
  });

  it("keeps the backoff when it is longer than the provider's wait", async () => {
    const waits: number[] = [];
    const err: Ev = { type: "error", code: "http_503", message: "busy", statusCode: 503, retryAfterMs: 1 };
    const { factory } = scripted([[err], [err], [{ type: "done" }]]);
    await collect(withTransportRetry(factory, { label: "t", delay: async (ms) => { waits.push(ms); } }));
    // Second backoff is 2000-2500 ms: the provider's 1 ms does not shorten it.
    expect(waits[1]).toBeGreaterThanOrEqual(2_000);
  });

  it("does not sit out a 90 s wait inside the call: the error goes up with its wait", async () => {
    const waits: number[] = [];
    const err: Ev = { type: "error", code: "http_429", message: "rate limited", statusCode: 429, retryAfterMs: 90_000 };
    const { factory, calls } = scripted([[err, { type: "done" }], [{ type: "text", delta: "never" }]]);
    const out = await collect(withTransportRetry(factory, { label: "t", delay: async (ms) => { waits.push(ms); } }));
    expect(calls()).toBe(1);
    expect(waits).toEqual([]);
    expect(out).toEqual([err, { type: "done" }]);
    expect(out.some((e) => e.type === "retry_notice")).toBe(false);
  });

  it("does not sit out a long wait a transport threw either", async () => {
    let calls = 0;
    const factory = () => {
      calls++;
      return (async function* (): AsyncGenerator<Ev> {
        throw new ProviderHttpError("429 rate limited", { statusCode: 429, retryAfterMs: 60_000 });
      })();
    };
    await expect(collect(withTransportRetry(factory, { label: "t", delay: noDelay }))).rejects.toMatchObject({ retryAfterMs: 60_000 });
    expect(calls).toBe(1);
  });

  it("yields a notice before each re-send, and a notice is not content: the next failure is still retried", async () => {
    const log: unknown[] = [];
    const err: Ev = { type: "error", code: "transport_error", message: "Overloaded (529)", statusCode: 529 };
    const { factory, calls } = scripted([[err], [err], [{ type: "text", delta: "ok" }, { type: "done" }]]);
    for await (const ev of withTransportRetry(factory, { label: "t", delay: recordingDelay(log) })) log.push(ev);
    expect(calls()).toBe(3);
    expect(log).toEqual([
      notice(2, "overload"), { waited: expect.any(Number) },
      notice(3, "overload"), { waited: expect.any(Number) },
      { type: "text", delta: "ok" }, { type: "done" },
    ]);
  });

  it("never retries a 402: the account cannot pay", async () => {
    const err: Ev = { type: "error", code: "http_402", message: "Payment required", statusCode: 402 };
    const { factory, calls } = scripted([[err, { type: "done" }]]);
    const out = await collect(withTransportRetry(factory, { label: "t", delay: noDelay }));
    expect(calls()).toBe(1);
    expect(out).toEqual([err, { type: "done" }]);
  });
});

describe("forwardRetryNotice", () => {
  it("reports a notice as a retry_notice status and nothing else", () => {
    const reports: AdapterReport[] = [];
    expect(forwardRetryNotice({ type: "retry_notice", attempt: 2, of: 3, waitMs: 8_000, reason: "overload" } as TransportRetryNotice, (r) => reports.push(r))).toBe(true);
    expect(forwardRetryNotice({ type: "text" }, (r) => reports.push(r))).toBe(false);
    expect(reports).toEqual([{ kind: "retry_notice", attempt: 2, of: 3, waitMs: 8_000, reason: "overload" }]);
  });
});
