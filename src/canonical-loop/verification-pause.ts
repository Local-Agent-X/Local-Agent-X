/**
 * When figures-check passes may start at all: the pause a provider's rate
 * limit puts on every one of them, and the most a single turn may start.
 *
 * Why it exists: on one install (2026-12-18, 23:00-01:00 UTC) the provider's
 * 5-hour limit was spent and asked for waits of up to ~7000 s. Each pass
 * failed on its first call (the background lane's whole retry budget is ~700 s,
 * so the ladder gave up at once), and the run started the next queued pass the
 * moment one ended: 7,079 passes from one turn, ~2 a second, 6,811 of them
 * failed. The artifact fingerprint did not stop it because it bounds when a
 * CHECK starts, not the passes inside one (figure-check-run.ts).
 *
 * So, three rules, all applied at the one place every pass is submitted
 * (verification-submit.ts) and the places that decide to start a check
 * (verification-spend.ts):
 *   - a pass that fails while its model is rate-limited pauses every pass
 *     until the provider's own reset time, logged once as
 *     "verification paused until HH:MM";
 *   - a pass whose model is refusing is not started (it would fail the same
 *     way);
 *   - one turn starts at most MAX_VERIFY_PASSES_PER_TURN passes, whatever asks
 *     for them (the turn's own ending, the before-done check, figures_check).
 * A check refused by the pause is not lost: verification-spend.ts arms it to
 * run once, when the pause ends.
 *
 * In memory only, like the rate-limit line it reads: a restart starts clean.
 */
import { rateLimitCoolDownLeftMs } from "../rate-limit-line.js";

import { createLogger } from "../logger.js";
const logger = createLogger("canonical-loop.verification-pause");

/** The most passes one turn starts. A routine check is at most 4 passes and a
 *  check the user asks for at most 11 (figure-check-run.ts
 *  MAX_FIGURES_PER_CHECK plus one unlisted pass), so 12 covers any one check
 *  and stops a turn that keeps asking. */
export const MAX_VERIFY_PASSES_PER_TURN = 12;

/** The longest pause kept for a reset time: a provider's weekly limit can
 *  name days, and a stale pause must never outlive the user's interest. */
const MAX_PAUSE_MS = 6 * 60 * 60 * 1000;

let pausedUntil = 0;
const passesByTurn = new Map<string, number>();
const cappedTurns = new Set<string>();
/** Turns remembered for the cap; old ones are dropped first. */
const MAX_TURNS_REMEMBERED = 500;

function clock(ms: number): string {
	return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Pause every pass until `until` (or longer, if already paused longer). */
export function pauseVerificationUntil(until: number, now = Date.now()): void {
	const capped = Math.min(until, now + MAX_PAUSE_MS);
	if (capped <= pausedUntil) return;
	const wasPaused = pausedUntil > now;
	pausedUntil = capped;
	if (!wasPaused) logger.warn(`[verify] verification paused until ${clock(capped)} (the model provider's rate limit is spent)`);
}

/**
 * A pass ended `failed`. When its model is rate-limited (the provider
 * recovery ladder opened its line on the 429), every pass waits for the reset.
 */
export function noteVerifyPassFailed(model: string | undefined, now = Date.now()): void {
	const left = rateLimitCoolDownLeftMs(model, now);
	if (left > 0) pauseVerificationUntil(now + left, now);
}

/** How long until passes may start again; 0 when they may now. `model`, when
 *  known, also counts its own rate-limit cool-down (it pauses too). */
export function verificationHeldMs(model?: string, now = Date.now()): number {
	const line = model ? rateLimitCoolDownLeftMs(model, now) : 0;
	if (line > 0) pauseVerificationUntil(now + line, now);
	return Math.max(0, pausedUntil - now);
}

/** Count one pass for turn `parentOpId`; false (logged once per turn) when
 *  the turn already started MAX_VERIFY_PASSES_PER_TURN. */
export function takeVerifyPass(parentOpId: string): boolean {
	const used = passesByTurn.get(parentOpId) ?? 0;
	if (used >= MAX_VERIFY_PASSES_PER_TURN) {
		if (!cappedTurns.has(parentOpId)) {
			cappedTurns.add(parentOpId);
			logger.warn(`[verify] ${parentOpId} started ${used} figures-check passes, the most one turn may; no more for it`);
		}
		return false;
	}
	passesByTurn.delete(parentOpId);
	passesByTurn.set(parentOpId, used + 1);
	while (passesByTurn.size > MAX_TURNS_REMEMBERED) {
		const oldest = passesByTurn.keys().next().value as string;
		passesByTurn.delete(oldest);
		cappedTurns.delete(oldest);
	}
	return true;
}

/** Test-only: no pause, no counts. */
export function _resetVerificationPauseForTests(): void {
	pausedUntil = 0;
	passesByTurn.clear();
	cappedTurns.clear();
}
