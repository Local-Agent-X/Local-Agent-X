// A figures check under a spent rate limit never resubmits. One install
// (2026-12-18) submitted 7,079 verify passes from one chat turn while the
// provider's 5-hour limit refused every call: each pass failed on its first
// call and the run started the next queued one at once. Pinned here: a failed
// pass ends its run; a pass that fails on a rate limit pauses every pass until
// the reset, logged once; a paused or capped submit starts nothing (no
// provider is even resolved); a check refused by the pause runs once, when the
// pause ends; one turn starts at most MAX_VERIFY_PASSES_PER_TURN passes.
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevLaxDir = process.env.LAX_DATA_DIR;
const laxDir = realpathSync(mkdtempSync(join(tmpdir(), "lax-verify-ratelimit-")));
process.env.LAX_DATA_DIR = laxDir;
mkdirSync(join(laxDir, "sessions"), { recursive: true });
afterAll(() => {
	if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
	else process.env.LAX_DATA_DIR = prevLaxDir;
	rmSync(laxDir, { recursive: true, force: true });
});

const calls = vi.hoisted(() => ({ resolveProvider: 0, warn: [] as string[] }));
// Counting the first step of building a pass's runtime is how "nothing was
// started" is observed: a pass that got past the gate resolves a provider.
vi.mock("../agent-request/resolve-provider.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	resolveProvider: () => { calls.resolveProvider++; return Promise.reject(new Error("no provider in this test")); },
}));
vi.mock("../logger.js", () => ({
	createLogger: () => ({
		info: () => {}, debug: () => {}, error: () => {},
		warn: (m: string) => { calls.warn.push(m); },
	}),
}));

const { noteRateLimited, clearRateLimitLines } = await import("../rate-limit-line.js");
const pause = await import("./verification-pause.js");
const { submitVerificationOp } = await import("./verification-submit.js");
const spend = await import("./verification-spend.js");

const MODEL = "claude-test-model";
const SEVEN_THOUSAND_S = 7_000_000;

function parent(id: string) {
	return { id, task: "build the deck" } as never;
}

beforeEach(() => {
	calls.resolveProvider = 0;
	calls.warn = [];
	clearRateLimitLines();
	spend._resetVerificationSpendForTests();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a pass that fails on a spent rate limit", () => {
	it("pauses every pass until the provider's reset, and says so once", () => {
		const now = Date.now();
		noteRateLimited(MODEL, SEVEN_THOUSAND_S, now);
		pause.noteVerifyPassFailed(MODEL, now);
		pause.noteVerifyPassFailed(MODEL, now + 1000);
		expect(pause.verificationHeldMs(undefined, now)).toBe(SEVEN_THOUSAND_S);
		expect(pause.verificationHeldMs(undefined, now + SEVEN_THOUSAND_S)).toBe(0);
		const lines = calls.warn.filter((m) => m.includes("verification paused until"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/paused until \d{1,2}:\d{2}/);
	});

	it("a failure that is not a rate limit pauses nothing", () => {
		pause.noteVerifyPassFailed(MODEL);
		expect(pause.verificationHeldMs()).toBe(0);
	});

	it("while paused, a submit starts nothing: no provider is resolved, nothing is resubmitted", async () => {
		noteRateLimited(MODEL, SEVEN_THOUSAND_S);
		pause.noteVerifyPassFailed(MODEL);
		for (let i = 0; i < 50; i++) {
			expect(await submitVerificationOp({ parentOp: parent("op_turn"), sessionId: "s1", deliverables: ["/x.md"] })).toBe(false);
		}
		expect(calls.resolveProvider).toBe(0);
	});
});

describe("the per-turn cap", () => {
	it(`one turn starts at most ${12} passes, however many times it asks`, async () => {
		for (let i = 0; i < 40; i++) {
			await submitVerificationOp({ parentOp: parent("op_turn_many"), sessionId: "s2", deliverables: ["/x.md"] });
		}
		expect(calls.resolveProvider).toBe(pause.MAX_VERIFY_PASSES_PER_TURN);
		expect(calls.warn.filter((m) => m.includes("the most one turn may"))).toHaveLength(1);
		// Another turn has its own count.
		await submitVerificationOp({ parentOp: parent("op_turn_next"), sessionId: "s2", deliverables: ["/x.md"] });
		expect(calls.resolveProvider).toBe(pause.MAX_VERIFY_PASSES_PER_TURN + 1);
	});
});

describe("a check the pause refused", () => {
	it("runs once, when the pause ends, not on every terminal until then", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const submitted: string[][] = [];
		spend._setVerificationSubmitterForTests(async (input) => { submitted.push(input.deliverables); return true; });
		spend._setVerificationDebounceMsForTests(10);
		const file = join(laxDir, "deck.md");
		writeFileSync(file, "The price was 10.5¢.\n");
		const sig = new Map([[file, spend.artifactSignature(file)!]]);

		noteRateLimited(MODEL, 60_000);
		pause.noteVerifyPassFailed(MODEL);
		spend.armVerificationDebounce("s3", parent("op_turn_a"), sig, [file]);
		await vi.advanceTimersByTimeAsync(10);
		expect(submitted).toHaveLength(0);
		// More terminals during the pause re-arm the one wait; none submits.
		spend.armVerificationDebounce("s3", parent("op_turn_b"), sig, [file]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(submitted).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(31_000);
		expect(submitted).toEqual([[file]]);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(submitted).toHaveLength(1);
		spend._setVerificationSubmitterForTests(null);
		spend._setVerificationDebounceMsForTests(null);
	});

	it("the before-done check does not hold the reply for a paused check", async () => {
		const submitted: string[][] = [];
		spend._setVerificationSubmitterForTests(async (input) => { submitted.push(input.deliverables); return true; });
		const file = join(laxDir, "sheet.md");
		writeFileSync(file, "Revenue rose 12%.\n");
		noteRateLimited(MODEL, SEVEN_THOUSAND_S);
		pause.noteVerifyPassFailed(MODEL);
		const result = await spend.checkBeforeDone("s4", parent("op_turn_c"), new Map([[file, spend.artifactSignature(file)!]]), [file]);
		expect(result).toBe("paused");
		expect(submitted).toHaveLength(0);
		spend._setVerificationSubmitterForTests(null);
		spend.cancelAllVerificationDebounces();
	});
});
