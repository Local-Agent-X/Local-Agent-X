/**
 * Telling the user a model subscription's sign-in is in trouble.
 *
 * A dead sign-in used to be a log line ("refresh token is dead — giving up
 * until you re-login"), and the user found out when their agent stopped
 * answering, sometimes from the phone with no way back to the computer. Now
 * it is an inbox notice, which rings a phone that takes notices: "lost" when
 * the provider rejected the long-lived refresh token, "ending" when the
 * sign-in is about to run out.
 *
 * "Ending" is read from the provider's own answers. Live, around 2026-08-25:
 * Anthropic's renewals twice came back with tokens under 15 minutes long (the
 * two-minute timer renewed a dozen times running), and soon after the refresh
 * token was refused as "Refresh token expired". A provider that normally
 * issues tokens for hours (`warnsEnding` on the refresh target) returning one
 * under an hour is that warning sign; the notice closes itself on the next
 * renewal that comes back normal.
 */
import { inboxSignInProblem, resolveSignInNotices } from "../inbox/producers.js";
import { createLogger } from "../logger.js";

const logger = createLogger("auth-sign-in");

/** A fresh access token this short, from a provider that normally issues
 *  tokens for hours, means the sign-in session is close to its end. */
export const ENDING_LIFETIME_MS = 60 * 60 * 1000;

export type SignInProvider = "anthropic" | "codex" | "xai";

const LABELS: Record<SignInProvider, string> = {
	anthropic: "Claude (your Anthropic subscription)",
	codex: "ChatGPT (your OpenAI subscription)",
	xai: "Grok (your xAI subscription)",
};

/** The subscription a provider signs in with, as the user knows it; null for one that has no sign-in. */
export function signInLabel(provider: string): string | null {
	return Object.hasOwn(LABELS, provider) ? LABELS[provider as SignInProvider] : null;
}

const today = (): string => new Date().toISOString().slice(0, 10);

const lostListeners = new Set<() => void>();

/** Hear when a sign-in is lost. Returns the unsubscribe. */
export function onSignInLost(heard: () => void): () => void {
	lostListeners.add(heard);
	return () => { lostListeners.delete(heard); };
}

/** The provider rejected the refresh token: the user must sign in again. */
export function noteSignInLost(provider: SignInProvider, reason: string): void {
	logger.error(`[auth-sign-in] ${provider} sign-in lost: ${reason.slice(0, 200)}`);
	inboxSignInProblem({
		provider, label: LABELS[provider], state: "lost", day: today(),
		detail: `The app could not renew your sign-in; the provider answered: ${reason.slice(0, 200)}`,
	});
	for (const heard of lostListeners) heard();
}

/** A refresh worked but handed back a token that runs out within the hour. */
export function noteSignInEnding(provider: SignInProvider, expiresAt: number): void {
	const minutes = Math.max(0, Math.round((expiresAt - Date.now()) / 60_000));
	logger.warn(`[auth-sign-in] ${provider} sign-in near its end: the refreshed token lasts ${minutes} min`);
	inboxSignInProblem({
		provider, label: LABELS[provider], state: "ending", day: today(),
		// No minute count in the text: a changed body reopens the item and rings
		// the phone again, and this repeats on every renewal until it ends.
		detail: "Its last renewal was good for less than an hour. That usually means the sign-in is close to its end, after which the provider refuses to renew it.",
	});
}

/** The sign-in renewed with a normal lifetime, or the user signed in again:
 *  close what was said about it. */
export function noteSignInHealthy(provider: SignInProvider): void {
	const closed = resolveSignInNotices(provider);
	if (closed > 0) logger.info(`[auth-sign-in] ${provider} sign-in healthy again; closed ${closed} notice(s)`);
}
