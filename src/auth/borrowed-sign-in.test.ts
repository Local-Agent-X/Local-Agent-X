/**
 * A server that reads its owner's sign-in in place never renews it.
 *
 * Regression (2026-12-29): an eval server, started on a data dir of its own
 * with the owner's Claude credential file to read in place, renewed the
 * sign-in when it neared expiry. The provider replaced the refresh token, the
 * new one was saved in the eval's throwaway data dir, and the owner's app was
 * left holding a token the provider no longer knew: signed out.
 *
 * Every provider whose sign-in is renewed is listed here by type, so a new
 * one fails to compile until it is covered.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ownDir = mkdtempSync(join(tmpdir(), "lax-borrowed-own-"));
const ownerDir = mkdtempSync(join(tmpdir(), "lax-borrowed-owner-"));
process.env.LAX_DATA_DIR = ownDir;

const { BORROWED_SIGN_IN_MESSAGE, PROBE_CREDENTIAL_PATH_ENV, borrowsASignIn, borrowsSignIn } = await import("./storage.js");
const { refreshAnthropicTokens } = await import("./anthropic.js");
const { refreshTokens } = await import("./index.js");
const { refreshXaiTokens } = await import("./xai.js");
const { tickAnthropic, tickCodex, tickXai } = await import("./refresh.js");
import type { SignInProvider } from "./sign-in-notice.js";

const SOON = Date.now() + 1000;
const RENEWALS: Record<SignInProvider, { file: string; renew: () => Promise<unknown>; tick: () => Promise<void> }> = {
  anthropic: {
    file: "anthropic-auth.json",
    renew: () => refreshAnthropicTokens({ accessToken: "a", refreshToken: "r", expiresAt: SOON, method: "oauth", provider: "anthropic" }),
    tick: tickAnthropic,
  },
  codex: {
    file: "auth.json",
    renew: () => refreshTokens({ accessToken: "a", refreshToken: "r", expiresAt: SOON } as Parameters<typeof refreshTokens>[0]),
    tick: tickCodex,
  },
  xai: {
    file: "xai-auth.json",
    renew: () => refreshXaiTokens({ accessToken: "a", refreshToken: "r", expiresAt: SOON, tokenEndpoint: "https://auth.x.ai/token" } as Parameters<typeof refreshXaiTokens>[0]),
    tick: tickXai,
  },
};

const fetchSpy = vi.fn(async () => { throw new Error("the provider must not be called"); });
beforeEach(() => { vi.stubGlobal("fetch", fetchSpy); fetchSpy.mockClear(); });
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.LAX_SELF_EDIT_PROBE;
  delete process.env[PROBE_CREDENTIAL_PATH_ENV];
});

describe.each(Object.entries(RENEWALS))("a borrowed %s sign-in", (_provider, { file, renew, tick }) => {
  const borrow = () => {
    process.env.LAX_SELF_EDIT_PROBE = "1";
    process.env[PROBE_CREDENTIAL_PATH_ENV] = join(ownerDir, file);
  };

  it("is never renewed, and the provider is never asked", async () => {
    borrow();
    expect(borrowsSignIn(join(ownDir, file))).toBe(true);
    await expect(renew()).rejects.toThrow(BORROWED_SIGN_IN_MESSAGE);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(join(ownDir, file))).toBe(false);
  });

  it("is left alone by the background renewal", async () => {
    borrow();
    expect(borrowsASignIn()).toBe(true);
    await tick();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is renewed as before by the app that owns it", async () => {
    expect(borrowsSignIn(join(ownDir, file))).toBe(false);
    expect(borrowsASignIn()).toBe(false);
    await expect(renew()).rejects.toThrow("the provider must not be called");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("borrowing", () => {
  it("needs both the probe flag and a credential path", () => {
    process.env[PROBE_CREDENTIAL_PATH_ENV] = join(ownerDir, "anthropic-auth.json");
    expect(borrowsASignIn()).toBe(false);
    expect(borrowsSignIn(join(ownDir, "anthropic-auth.json"))).toBe(false);
  });
});

afterAll(() => { for (const d of [ownDir, ownerDir]) rmSync(d, { recursive: true, force: true }); });
