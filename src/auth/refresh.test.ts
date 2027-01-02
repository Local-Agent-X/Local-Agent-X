/**
 * Background auth-refresh must STOP retrying a permanently-dead credential.
 *
 * Regression (2026-07-02): a 12-day-expired legacy Anthropic refresh token made
 * the 2-minute timer POST a refresh every tick, each returning
 * `400 invalid_grant`, flooding server.log with an error line every 2 minutes
 * for hours — while the user was signed in fine via the Claude CLI creds. The
 * fix classifies unrecoverable OAuth errors and gives up on that exact token
 * until a fresh login (new refresh token) re-arms it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const loadAnthropicTokens = vi.fn();
const refreshAnthropicTokens = vi.fn();
const loadTokens = vi.fn(() => null);
const refreshTokens = vi.fn();
const loadXaiTokens = vi.fn(() => null);
const refreshXaiTokens = vi.fn();
const clearXaiTokensIfStill = vi.fn();
const noteSignInLost = vi.fn();
const noteSignInEnding = vi.fn();
const noteSignInHealthy = vi.fn();
vi.mock("./anthropic.js", () => ({ loadAnthropicTokens, refreshAnthropicTokens }));
vi.mock("./index.js", () => ({ loadTokens, refreshTokens }));
vi.mock("./xai.js", () => ({ loadXaiTokens, refreshXaiTokens, clearXaiTokensIfStill }));
vi.mock("./sign-in-notice.js", () => ({ ENDING_LIFETIME_MS: 60 * 60 * 1000, noteSignInLost, noteSignInEnding, noteSignInHealthy }));

const { tickAnthropic, tickCodex, tickXai, startAuthRefreshTimer, stopAuthRefreshTimer, _resetAbandonedRefreshTokens } =
  await import("./refresh.js");
const { renewalWasRefused } = await import("./renewal-outcome.js");
const { readErrorBody, RefreshRefusedError } = await import("../provider-error.js");

const EXPIRED = { accessToken: "a", refreshToken: "dead-token", expiresAt: 1, method: "oauth" as const, provider: "anthropic" as const };

beforeEach(() => {
  vi.clearAllMocks();
  loadTokens.mockReturnValue(null);
  loadXaiTokens.mockReturnValue(null);
  _resetAbandonedRefreshTokens();
});

/** What a renewal throws for an answer with this status and body. */
async function refusal(status: number, body: string): Promise<Error> {
  const read = await readErrorBody(new Response(body, { status }));
  return new RefreshRefusedError(`refresh failed (${status}): ${read.text}`, read);
}

describe("renewalWasRefused", () => {
  it("flags OAuth 'credential is dead' codes", async () => {
    for (const code of ["invalid_grant", "unauthorized_client", "invalid_token"]) {
      expect(renewalWasRefused(await refusal(400, JSON.stringify({ error: code }))), code).toBe(true);
    }
  });

  it("does NOT flag transient failures — those should keep retrying", () => {
    for (const body of [
      "Token refresh failed (503): upstream unavailable",
      "fetch failed: ECONNRESET",
      "The operation was aborted due to timeout",
      "Token refresh failed (429): rate limited",
    ]) expect(renewalWasRefused(new Error(body))).toBe(false);
  });
});

describe("a dead credential whose body is worded so that masking takes the code", () => {
  it("is still given up on: the code is read from what the provider said", async () => {
    const failure = await refusal(400, '{"a":"\\"password\\":","error":"invalid_grant"}');
    const shown = failure.message.slice(failure.message.indexOf("{"));
    expect(() => JSON.parse(shown) as unknown).toThrow(); // what is shown can no longer be read for a code
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockRejectedValue(failure);
    await tickAnthropic();
    await tickAnthropic();
    expect(refreshAnthropicTokens).toHaveBeenCalledTimes(1);
  });
});

describe("tickAnthropic give-up behavior", () => {
  it("stops retrying after an invalid_grant — second tick does not call refresh", async () => {
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockRejectedValue(await refusal(400, '{"error": "invalid_grant"}'));

    await tickAnthropic();
    await tickAnthropic();
    await tickAnthropic();

    expect(refreshAnthropicTokens).toHaveBeenCalledTimes(1); // gave up after the first failure
  });

  it("keeps retrying a transient failure across ticks", async () => {
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockRejectedValue(new Error("Token refresh failed (503): upstream unavailable"));

    await tickAnthropic();
    await tickAnthropic();

    expect(refreshAnthropicTokens).toHaveBeenCalledTimes(2); // still trying
  });

  it("re-arms when a fresh login supplies a new refresh token", async () => {
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockRejectedValue(await refusal(400, '{"error":"invalid_grant"}'));
    await tickAnthropic(); // abandons "dead-token"

    // User re-logs-in: new file, new refresh token, still near expiry.
    loadAnthropicTokens.mockReturnValue({ ...EXPIRED, refreshToken: "fresh-token" });
    await tickAnthropic();

    expect(refreshAnthropicTokens).toHaveBeenCalledTimes(2); // tried again for the new token
  });
});

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DEAD = 'refresh failed (400): {"error":"invalid_grant"}';

// Every subscription sign-in LAX owns renews in the background. xAI was left
// out until 2026-12-03: a Grok sign-in that sat idle had nothing renewing it
// and nothing to say it had died (a live Grok sign-out, July 2026).
describe("every subscription provider renews in the background", () => {
  afterEach(() => {
    stopAuthRefreshTimer();
    vi.useRealTimers();
  });

  it("the timer's first pass renews ChatGPT, Anthropic and xAI when each is due", async () => {
    loadTokens.mockReturnValue({ accessToken: "c", refreshToken: "c-r", expiresAt: 1 } as never);
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    loadXaiTokens.mockReturnValue({ accessToken: "x", refreshToken: "x-r", expiresAt: 1, provider: "xai" } as never);
    refreshTokens.mockResolvedValue({ accessToken: "c2", refreshToken: "c-r2", expiresAt: Date.now() + 5 * HOUR });
    refreshAnthropicTokens.mockResolvedValue({ ...EXPIRED, expiresAt: Date.now() + 5 * HOUR });
    refreshXaiTokens.mockResolvedValue({ accessToken: "x2", refreshToken: "x-r2", expiresAt: Date.now() + 5 * HOUR, provider: "xai" });
    startAuthRefreshTimer();
    stopAuthRefreshTimer();
    await vi.waitFor(() => {
      expect(refreshTokens).toHaveBeenCalledTimes(1);
      expect(refreshAnthropicTokens).toHaveBeenCalledTimes(1);
      expect(refreshXaiTokens).toHaveBeenCalledTimes(1);
    });
  });

  it("leaves a sign-in alone while it has more than the window left", async () => {
    loadXaiTokens.mockReturnValue({ accessToken: "x", refreshToken: "x-r", expiresAt: Date.now() + 5 * HOUR, provider: "xai" } as never);
    await tickXai();
    expect(refreshXaiTokens).not.toHaveBeenCalled();
  });

  it.each([1, 5, 9])("renews a sign-in that is still valid with %i minutes left", async (minutesLeft) => {
    const xai = { accessToken: "x", refreshToken: "x-r", expiresAt: Date.now() + minutesLeft * MINUTE, provider: "xai" };
    loadXaiTokens.mockReturnValue(xai as never);
    refreshXaiTokens.mockResolvedValue({ ...xai, accessToken: "x2", expiresAt: Date.now() + 5 * HOUR });
    await tickXai();
    expect(refreshXaiTokens).toHaveBeenCalledTimes(1);
  });

  it("leaves a sign-in alone when it is just outside the window", async () => {
    loadXaiTokens.mockReturnValue({ accessToken: "x", refreshToken: "x-r", expiresAt: Date.now() + 12 * MINUTE, provider: "xai" } as never);
    await tickXai();
    expect(refreshXaiTokens).not.toHaveBeenCalled();
  });

  it("keeps checking after launch: a sign-in that comes due later is renewed before it expires", async () => {
    vi.useFakeTimers();
    const expiresAt = Date.now() + HOUR;
    const providers = [
      { load: loadTokens, refresh: refreshTokens, signIn: { accessToken: "c", refreshToken: "c-r", expiresAt } },
      { load: loadAnthropicTokens, refresh: refreshAnthropicTokens, signIn: { ...EXPIRED, refreshToken: "a-r", expiresAt } },
      { load: loadXaiTokens, refresh: refreshXaiTokens, signIn: { accessToken: "x", refreshToken: "x-r", expiresAt, provider: "xai" } },
    ];
    for (const { load, refresh, signIn } of providers) {
      load.mockReturnValue(signIn as never);
      refresh.mockImplementation(async () => {
        const renewed = { ...signIn, expiresAt: Date.now() + 5 * HOUR };
        load.mockReturnValue(renewed as never);
        return renewed;
      });
    }

    startAuthRefreshTimer();
    await vi.advanceTimersByTimeAsync(HOUR / 2);
    for (const { refresh } of providers) expect(refresh).not.toHaveBeenCalled(); // not due yet

    await vi.advanceTimersByTimeAsync(HOUR / 2 - MINUTE); // a minute before they expire
    for (const { refresh } of providers) expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("a refused renewal", () => {
  it("tells the user the sign-in is lost, once, and clears a dead xAI sign-in", async () => {
    loadXaiTokens.mockReturnValue({ accessToken: "x", refreshToken: "x-dead", expiresAt: 1, provider: "xai" } as never);
    refreshXaiTokens.mockRejectedValue(await refusal(400, '{"error":"invalid_grant"}'));
    await tickXai();
    await tickXai();
    expect(noteSignInLost).toHaveBeenCalledTimes(1);
    expect(noteSignInLost).toHaveBeenCalledWith("xai", DEAD);
    expect(clearXaiTokensIfStill).toHaveBeenCalledWith("x-dead");
  });

  it("is not a lost sign-in when the store already holds a newer refresh token", async () => {
    loadTokens
      .mockReturnValueOnce({ accessToken: "c", refreshToken: "c-old", expiresAt: 1 } as never)
      .mockReturnValue({ accessToken: "c2", refreshToken: "c-new", expiresAt: Date.now() + HOUR } as never);
    refreshTokens.mockRejectedValue(await refusal(400, '{"error":"invalid_grant"}'));
    await tickCodex();
    expect(noteSignInLost).not.toHaveBeenCalled();
    loadTokens.mockReturnValue({ accessToken: "c3", refreshToken: "c-old", expiresAt: 1 } as never);
    await tickCodex();
    expect(refreshTokens).toHaveBeenCalledTimes(2); // c-old was not given up on
  });

  it("closes the lost notice when the user signs in again", async () => {
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockRejectedValue(await refusal(400, '{"error":"invalid_grant"}'));
    await tickAnthropic();
    expect(noteSignInLost).toHaveBeenCalledWith("anthropic", DEAD);
    loadAnthropicTokens.mockReturnValue({ ...EXPIRED, refreshToken: "signed-in-again", expiresAt: Date.now() + 5 * HOUR });
    await tickAnthropic();
    expect(noteSignInHealthy).toHaveBeenCalledWith("anthropic");
  });
});

// Live, around 2026-08-25: Anthropic's renewals came back under 15 minutes
// long, a dozen in a row, and soon after the refresh token was refused.
describe("a renewal that comes back short", () => {
  it("warns that an Anthropic sign-in is about to end", async () => {
    const short = Date.now() + 10 * 60 * 1000;
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockResolvedValue({ ...EXPIRED, expiresAt: short });
    await tickAnthropic();
    expect(noteSignInEnding).toHaveBeenCalledWith("anthropic", short);
    expect(noteSignInHealthy).not.toHaveBeenCalled();
  });

  it("warns that an xAI sign-in is about to end", async () => {
    const short = Date.now() + 10 * 60 * 1000;
    loadXaiTokens.mockReturnValue({ accessToken: "x", refreshToken: "x-r", expiresAt: 1, provider: "xai" } as never);
    refreshXaiTokens.mockResolvedValue({ accessToken: "x2", refreshToken: "x-r2", expiresAt: short, provider: "xai" });
    await tickXai();
    expect(noteSignInEnding).toHaveBeenCalledWith("xai", short);
    expect(noteSignInHealthy).not.toHaveBeenCalled();
  });

  it("closes the warning when a renewal comes back normal", async () => {
    loadAnthropicTokens.mockReturnValue(EXPIRED);
    refreshAnthropicTokens.mockResolvedValue({ ...EXPIRED, expiresAt: Date.now() + 5 * HOUR });
    await tickAnthropic();
    expect(noteSignInEnding).not.toHaveBeenCalled();
    expect(noteSignInHealthy).toHaveBeenCalledWith("anthropic");
  });

  it("does not read a short ChatGPT token as a warning (its normal lifetime is not known here)", async () => {
    loadTokens.mockReturnValue({ accessToken: "c", refreshToken: "c-r", expiresAt: 1 } as never);
    refreshTokens.mockResolvedValue({ accessToken: "c2", refreshToken: "c-r2", expiresAt: Date.now() + 10 * 60 * 1000 });
    await tickCodex();
    expect(noteSignInEnding).not.toHaveBeenCalled();
  });
});
