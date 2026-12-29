/**
 * A renewal that races another renewal, or a new sign-in, never signs the
 * user out of a sign-in that still works.
 *
 * - xAI: a refresh refused as dead deleted the stored sign-in outright, even
 *   when the store by then held a newer refresh token (a sign-in, another
 *   renewal). Live July 2026: "Invalid or unknown refresh token", then
 *   "cleared, re-login required". Now it clears only the token that died,
 *   and a newer one in the store is used.
 * - Anthropic: the background timer and a turn's lazy refresh could both find
 *   the token expired (right after the computer wakes) and each send the same
 *   refresh token; the provider rotates it on the first, so the second is
 *   spent. Now concurrent refreshes share one request, as Codex's and xAI's
 *   already did.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-sign-in-races-"));

const stores = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./storage.js", () => ({
	readProviderCredentials: (_path: string, scope: string) => stores.get(scope) ?? null,
	borrowsSignIn: () => false,
	writeProviderCredentials: (_path: string, scope: string, value: unknown) => { stores.set(scope, value); },
}));
const noteSignInLost = vi.hoisted(() => vi.fn());
vi.mock("./sign-in-notice.js", () => ({ noteSignInLost }));

const xai = await import("./xai.js");
const anthropic = await import("./anthropic.js");

const HOUR = 60 * 60 * 1000;
const xaiTokens = (refreshToken: string, expiresAt: number) => ({
	accessToken: `access-for-${refreshToken}`, refreshToken, expiresAt, tokenEndpoint: "https://auth.x.ai/oauth2/token", provider: "xai" as const,
});

beforeEach(() => {
	stores.clear();
	noteSignInLost.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("xAI: a dead refresh token clears only itself", () => {
	it("clearXaiTokensIfStill leaves a store that holds a different token", () => {
		stores.set("xai", xaiTokens("newer", Date.now() + 5 * HOUR));
		expect(xai.clearXaiTokensIfStill("dead")).toBe(false);
		expect(xai.loadXaiTokens()?.refreshToken).toBe("newer");
	});

	it("getXaiApiKey uses the newer sign-in a racing save left, instead of deleting it", async () => {
		stores.set("xai", xaiTokens("dead", Date.now() - 1000));
		vi.stubGlobal("fetch", vi.fn(async () => {
			// While this refresh was in flight, the user signed in again.
			stores.set("xai", xaiTokens("signed-in-again", Date.now() + 5 * HOUR));
			return new Response('{"error":"invalid_grant","error_description":"Invalid or unknown refresh token"}', { status: 400 });
		}));
		expect(await xai.getXaiApiKey()).toBe("access-for-signed-in-again");
		expect(xai.loadXaiTokens()?.refreshToken).toBe("signed-in-again");
		expect(noteSignInLost).not.toHaveBeenCalled();
	});

	it("still clears, and tells the user, when the dead token is the one stored", async () => {
		stores.set("xai", xaiTokens("dead", Date.now() - 1000));
		vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"invalid_grant"}', { status: 400 })));
		expect(await xai.getXaiApiKey()).toBeNull();
		expect(noteSignInLost).toHaveBeenCalledWith("xai", expect.stringContaining("invalid_grant"));
	});
});

describe("Anthropic: concurrent refreshes share one request", () => {
	it("two callers that find the token expired send the refresh token once", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 28800 }), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const expired = { accessToken: "a1", refreshToken: "r1", expiresAt: 1, method: "oauth" as const, provider: "anthropic" as const };
		const [one, two] = await Promise.all([anthropic.refreshAnthropicTokens(expired), anthropic.refreshAnthropicTokens(expired)]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(one.refreshToken).toBe("r2");
		expect(two.refreshToken).toBe("r2");
		// Once settled, a later refresh is a new request.
		await anthropic.refreshAnthropicTokens(one);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});
