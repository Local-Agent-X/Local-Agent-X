/**
 * The paste-the-code Claude sign-in, from the authorize URL to the credential
 * a later request uses. Real sign-in, real encrypted store (in the test's
 * throwaway home); only the token endpoint is a stub, and the store's key is a
 * made-up one so the machine's keychain is never involved.
 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_URL, deleteAnthropicTokens, getAnthropicDirectToken, loadAnthropicTokens } from "./anthropic.js";
import { cancelAnthropicCliOAuth, completeAnthropicCliOAuth, startAnthropicCliOAuth } from "./anthropic-login.js";
import { _resetMasterKeyCacheForTests, _setMasterKeyCacheForTests } from "./storage.js";

const tokenEndpoint = vi.fn<(url: string, body: Record<string, string>) => Record<string, unknown>>();

beforeEach(() => {
  // The store resolves under the throwaway home, and nothing outranks it.
  vi.stubEnv("LAX_DATA_DIR", undefined);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
  vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", undefined);
  _setMasterKeyCacheForTests(randomBytes(32));
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) =>
    Response.json(tokenEndpoint(String(url), JSON.parse(String(init.body)))));
});

afterEach(() => {
  cancelAnthropicCliOAuth();
  deleteAnthropicTokens();
  _resetMasterKeyCacheForTests();
  tokenEndpoint.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Start a sign-in and return the state its authorization page hands back. */
function startSignIn(): string {
  const state = new URL(startAnthropicCliOAuth().authUrl).searchParams.get("state");
  if (!state) throw new Error("the authorize URL carries no state");
  return state;
}

describe("Claude subscription sign-in", () => {
  it("a grant with a refresh token is renewed once its access token runs out", async () => {
    tokenEndpoint.mockImplementation((_url, body) => body.grant_type === "refresh_token"
      ? { access_token: "renewed-access", refresh_token: "second-refresh", expires_in: 3600 }
      // Shorter than the margin renewal keeps, so it is due at the next use.
      : { access_token: "first-access", refresh_token: "first-refresh", expires_in: 1 });

    await completeAnthropicCliOAuth(`pasted-code#${startSignIn()}`);

    expect(tokenEndpoint).toHaveBeenCalledExactlyOnceWith(TOKEN_URL,
      expect.objectContaining({ grant_type: "authorization_code", code: "pasted-code" }));
    expect(loadAnthropicTokens()).toMatchObject({ method: "oauth", accessToken: "first-access", refreshToken: "first-refresh" });

    expect(await getAnthropicDirectToken()).toBe("renewed-access");
    expect(tokenEndpoint).toHaveBeenLastCalledWith(TOKEN_URL,
      expect.objectContaining({ grant_type: "refresh_token", refresh_token: "first-refresh" }));
  });

  it("a grant without a refresh token is kept and used as a plain token", async () => {
    tokenEndpoint.mockReturnValue({ access_token: "only-access", expires_in: 3600 });

    await completeAnthropicCliOAuth(`pasted-code#${startSignIn()}`);

    expect(loadAnthropicTokens()).toMatchObject({ method: "token", accessToken: "only-access" });
    expect(await getAnthropicDirectToken()).toBe("only-access");
  });

  it("a code from a different sign-in is refused before it is sent, and nothing is stored", async () => {
    tokenEndpoint.mockReturnValue({ access_token: "other-access", refresh_token: "other-refresh", expires_in: 3600 });
    const earlierState = startSignIn();
    startSignIn();

    await expect(completeAnthropicCliOAuth(`pasted-code#${earlierState}`)).rejects.toThrow(/doesn't match this sign-in.*Start again/);

    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(loadAnthropicTokens()).toBeNull();
  });
});
