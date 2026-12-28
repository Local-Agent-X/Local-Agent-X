import { describe, it, expect, afterEach, vi } from "vitest";
import { rmSync } from "node:fs";

import { aggregateOpUsage, lastTurnUsage, opCallUsage, roundPromptTokens } from "./op-usage.js";
import { insertOpTurn } from "./store.js";
import { opDir } from "../ops/event-log.js";
import type { OpTurnRow } from "./types.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { ANTHROPIC_ADAPTER_NAME } from "./adapters/anthropic/types.js";
import { CODEX_ADAPTER_NAME } from "./adapters/codex.js";
import { GEMINI_NATIVE_ADAPTER_NAME } from "./adapters/gemini-native.js";
import { OPENAI_COMPAT_ADAPTER_NAME } from "./adapters/openai-compat/types.js";

// op_turns live under the module-load-fixed OPS_BASE (event-log.ts), so each
// test uses a unique opId and removes its opDir afterwards.
const cleanup: string[] = [];
afterEach(() => {
	for (const id of cleanup.splice(0)) {
		try { rmSync(opDir(id), { recursive: true, force: true }); } catch { /* ignore */ }
	}
});

interface TurnOpts {
	adapterName?: string;
	/** Explicit boolean = stamped row; undefined = pre-marker-era row. */
	viewCompacted?: boolean;
	viewShape?: string;
	observedTools?: string[];
}

function turn(opId: string, turnIdx: number, providerPayload: unknown, opts: TurnOpts = {}): OpTurnRow {
	return {
		opId,
		turnIdx,
		providerState: {
			adapterName: opts.adapterName ?? "anthropic",
			adapterVersion: "1",
			providerPayload,
			...(opts.viewCompacted !== undefined ? { viewCompacted: opts.viewCompacted } : {}),
			...(opts.viewShape !== undefined ? { viewShape: opts.viewShape } : {}),
		},
		toolCallSummary: [],
		...(opts.observedTools ? { observedTools: opts.observedTools } : {}),
		terminalReason: null,
		redirectConsumed: false,
		createdAt: "2026-07-07T10:00:00.000Z",
	};
}

const fullUsage = {
	model: "claude-sonnet-4-6", // 200k window
	usageInputTokens: 2_000,
	usageOutputTokens: 200,
	cacheReadTokens: 40_000,
	cacheCreateTokens: 300,
};

/** A row the anchor should accept: stamped uncompacted, full anthropic usage. */
const stamped = { viewCompacted: false } as const;

describe("lastTurnUsage — real context size of the LAST turn with usage", () => {
	it("returns the last turn's usage sum, not the cumulative total", () => {
		const opId = "op_ltu_test_last";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { ...fullUsage, usageInputTokens: 1_000, usageOutputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 900 }, stamped));
		insertOpTurn(turn(opId, 1, fullUsage, stamped));
		expect(lastTurnUsage(opId)).toEqual({ turnIdx: 1, contextTokens: 42_500, viewShape: "" });
	});

	it("skips trailing turns without usage and anchors on the last one that has it", () => {
		const opId = "op_ltu_test_skip";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage, stamped));
		insertOpTurn(turn(opId, 1, {}, stamped)); // committed turn, no usage recorded
		expect(lastTurnUsage(opId)).toEqual({ turnIdx: 0, contextTokens: 42_500, viewShape: "" });
	});

	it("returns null when no turn recorded usage (and for unknown ops)", () => {
		const opId = "op_ltu_test_none";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { model: "m" }));
		expect(lastTurnUsage(opId)).toBeNull();
		expect(lastTurnUsage("op_ltu_test_missing")).toBeNull();
	});

	// Regression (stale-anchor-after-compaction): compaction is EPHEMERAL, so a
	// turn whose request was the compacted view records usage far below the full
	// replay the next turn rebuilds. Anchoring on it would report the context as
	// small, skip re-compaction, and send the over-window history raw.
	// A reshaped view that names its shape is a reading the caller can use, for
	// a view of that shape only: refusing every reshaped turn left an op on the
	// characters estimate from its first stubbed tool result on.
	it("returns a reshaped turn's usage with the shape of the view it measured", () => {
		const opId = "op_ltu_test_shaped";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage, stamped));
		insertOpTurn(turn(opId, 1, { ...fullUsage, cacheReadTokens: 5_000 }, { viewCompacted: true, viewShape: "m7|abc:12" }));
		expect(lastTurnUsage(opId)).toEqual({ turnIdx: 1, contextTokens: 7_500, viewShape: "m7|abc:12" });
	});

	it("refuses the anchor when the anchoring turn's view was compacted and names no shape", () => {
		const opId = "op_ltu_test_compacted";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage, stamped));
		insertOpTurn(turn(opId, 1, { ...fullUsage, cacheReadTokens: 5_000 }, { viewCompacted: true }));
		expect(lastTurnUsage(opId)).toBeNull();
	});

	it("does not rehabilitate a refused anchor from an earlier turn", () => {
		const opId = "op_ltu_test_no_rehab";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage, stamped)); // clean, but stale
		insertOpTurn(turn(opId, 1, fullUsage, { viewCompacted: true }));
		expect(lastTurnUsage(opId)).toBeNull();
	});

	// CLI-proxy path: the terminal result frame reports usage summed across
	// in-stream tool iterations (empirically: totals above the model's window
	// on observedTools turns), so it is not a context-size reading.
	it("refuses the anchor when the turn ran provider-side tools in-stream", () => {
		const opId = "op_ltu_test_observed";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage, { ...stamped, observedTools: ["mcp__lax__glob"] }));
		expect(lastTurnUsage(opId)).toBeNull();
	});

	// "Absent" is not "0": rows persisted before cache capture existed (and any
	// path that drops cache fields) would silently lose the cached prefix.
	it("refuses the anchor when cache fields are missing", () => {
		const opId = "op_ltu_test_nocache";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { model: "claude-sonnet-4-6", usageInputTokens: 5_000, usageOutputTokens: 500 }, stamped));
		expect(lastTurnUsage(opId)).toBeNull();
	});

	// Anthropic's input EXCLUDES the cached prefix; every other adapter's
	// INCLUDES it, so there the cached tokens are not added again. Every
	// provider is listed with the adapter that records its usage, so a new one
	// fails until it is.
	const ADAPTER_OF: Record<ProviderId, string> = {
		anthropic: ANTHROPIC_ADAPTER_NAME, "anthropic-api": ANTHROPIC_ADAPTER_NAME,
		codex: CODEX_ADAPTER_NAME, gemini: GEMINI_NATIVE_ADAPTER_NAME,
		openai: OPENAI_COMPAT_ADAPTER_NAME, xai: OPENAI_COMPAT_ADAPTER_NAME, local: OPENAI_COMPAT_ADAPTER_NAME,
		"ollama-cloud": OPENAI_COMPAT_ADAPTER_NAME, custom: OPENAI_COMPAT_ADAPTER_NAME,
	};
	it("lists every provider", () => {
		expect(Object.keys(ADAPTER_OF).sort()).toEqual([...PROVIDER_IDS].sort());
	});
	it.each(Object.entries(ADAPTER_OF))("sizes %s by its own token count (%s)", (provider, adapterName) => {
		const opId = `op_ltu_test_provider_${provider}`;
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { ...fullUsage, promptCachedTokens: 1_500 }, { ...stamped, adapterName }));
		expect(lastTurnUsage(opId)?.contextTokens).toBe(adapterName === ANTHROPIC_ADAPTER_NAME ? 42_500 : 2_200);
	});
	it("refuses an adapter whose counts it does not know, and a reply that took several requests", () => {
		cleanup.push("op_ltu_test_unknown", "op_ltu_test_legs");
		insertOpTurn(turn("op_ltu_test_unknown", 0, fullUsage, { ...stamped, adapterName: "app_build" }));
		insertOpTurn(turn("op_ltu_test_legs", 0, { ...fullUsage, cutOffContinuations: 1 }, { ...stamped, adapterName: OPENAI_COMPAT_ADAPTER_NAME }));
		expect(lastTurnUsage("op_ltu_test_unknown")).toBeNull();
		expect(lastTurnUsage("op_ltu_test_legs")).toBeNull();
	});
});

describe("lastTurnUsage — era marker and plausibility clamp", () => {
	// The commit choke point stamps viewCompacted as an explicit boolean on
	// EVERY turn. A row without the boolean predates reliable recording —
	// store audit found pre-marker tool-less rows carrying cumulative usage
	// (haiku tool-less turns at 245k+ against a 200k window).
	it("refuses pre-marker-era rows (viewCompacted absent)", () => {
		const opId = "op_ltu_test_era";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage)); // no stamp at all
		expect(lastTurnUsage(opId)).toBeNull();
	});

	it("anchors on an explicitly-stamped uncompacted row", () => {
		const opId = "op_ltu_test_stamped";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, fullUsage, { viewCompacted: false }));
		expect(lastTurnUsage(opId)).toEqual({ turnIdx: 0, contextTokens: 42_500, viewShape: "" });
	});

	// Backstop for cumulative rows that slip past the era marker: a context
	// larger than the model's window is physically impossible for one request.
	it("refuses a context total above the model's window", () => {
		const opId = "op_ltu_test_overwindow";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { ...fullUsage, cacheReadTokens: 197_501, usageInputTokens: 1_000, usageOutputTokens: 1_000, cacheCreateTokens: 500 }, stamped)); // 200_001 > 200k
		expect(lastTurnUsage(opId)).toBeNull();
	});

	it("anchors at exactly the window boundary", () => {
		const opId = "op_ltu_test_atwindow";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { ...fullUsage, cacheReadTokens: 197_500, usageInputTokens: 1_000, usageOutputTokens: 1_000, cacheCreateTokens: 500 }, stamped)); // == 200k
		expect(lastTurnUsage(opId)).toEqual({ turnIdx: 0, contextTokens: 200_000, viewShape: "" });
	});

	it("refuses when the turn recorded no model — clamp cannot default", () => {
		const opId = "op_ltu_test_nomodel";
		cleanup.push(opId);
		const { model: _unused, ...noModel } = fullUsage;
		insertOpTurn(turn(opId, 0, noModel, stamped));
		expect(lastTurnUsage(opId)).toBeNull();
	});
});

// The clamp sizes against the EFFECTIVE window for the op's billing lane,
// passed by the caller. On a 1M-rated model (opus-4-8) a 300k total is a valid
// single request on the API but physically impossible on the subscription lane
// (measured ceiling 276k for opus-4-8), so the same row anchors on api and is
// refused on cli; a model the lane was never measured on keeps the 200k
// fallback. Omitting the lane is the subscription lane.
describe("lastTurnUsage — lane-aware plausibility clamp", () => {
	// opus-4-8 total = 300k: 297_500 + 1_000 + 500 + 1_000.
	const opus300k = { model: "claude-opus-4-8", usageInputTokens: 1_000, usageOutputTokens: 1_000, cacheReadTokens: 297_500, cacheCreateTokens: 500 };

	it("anchors a 300k opus-4-8 turn on the api lane (nominal 1M window)", () => {
		const opId = "op_ltu_test_tp_api";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, opus300k, stamped));
		expect(lastTurnUsage(opId, "api")).toEqual({ turnIdx: 0, contextTokens: 300_000, viewShape: "" });
	});

	it("refuses the same 300k opus-4-8 turn on the subscription lane (276k measured ceiling)", () => {
		const opId = "op_ltu_test_tp_cli";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, opus300k, stamped));
		expect(lastTurnUsage(opId, "cli")).toBeNull();
		expect(lastTurnUsage(opId)).toBeNull();
	});

	it("anchors a 250k opus-4-8 turn on the subscription lane: under what the lane has served", () => {
		const opId = "op_ltu_test_tp_cli_proven";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { model: "claude-opus-4-8", usageInputTokens: 1_000, usageOutputTokens: 1_000, cacheReadTokens: 247_500, cacheCreateTokens: 500 }, stamped));
		expect(lastTurnUsage(opId, "cli")).toEqual({ turnIdx: 0, contextTokens: 250_000, viewShape: "" });
	});

	it("refuses a 250k turn on the subscription lane for a model the lane was never measured on", () => {
		const opId = "op_ltu_test_tp_cli_unmeasured";
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { model: "claude-sonnet-5", usageInputTokens: 1_000, usageOutputTokens: 1_000, cacheReadTokens: 247_500, cacheCreateTokens: 500 }, stamped));
		expect(lastTurnUsage(opId, "cli")).toBeNull();
		expect(lastTurnUsage(opId, "api")).toEqual({ turnIdx: 0, contextTokens: 250_000, viewShape: "" });
	});

	it("still anchors a plausible sub-ceiling opus-4-8 turn on the subscription lane", () => {
		const opId = "op_ltu_test_tp_cli_ok";
		cleanup.push(opId);
		// total = 150k, well under every ceiling.
		insertOpTurn(turn(opId, 0, { model: "claude-opus-4-8", usageInputTokens: 1_000, usageOutputTokens: 1_000, cacheReadTokens: 147_500, cacheCreateTokens: 500 }, stamped));
		expect(lastTurnUsage(opId, "cli")).toEqual({ turnIdx: 0, contextTokens: 150_000, viewShape: "" });
	});
});

describe("roundPromptTokens — the prompt one round sent, for the context meter", () => {
	it("counts an OpenAI-style prompt as reported: prompt_tokens already includes the cached prefix", () => {
		const t = turn("op-rpt-1", 0, { usageInputTokens: 58_686, promptCachedTokens: 40_000, model: "qwen3.6:27b" }, { adapterName: "openai-compat", viewCompacted: true });
		expect(roundPromptTokens(t)).toBe(58_686);
	});

	it("adds the cache fields back for Anthropic, whose input_tokens excludes them", () => {
		const t = turn("op-rpt-2", 0, { usageInputTokens: 1_000, cacheReadTokens: 30_000, cacheCreateTokens: 2_000, model: "claude-sonnet-5" }, { viewCompacted: false });
		expect(roundPromptTokens(t)).toBe(33_000);
	});

	it("counts a compacted round: that view is what the model saw", () => {
		const t = turn("op-rpt-3", 0, { usageInputTokens: 39_000, model: "qwen3.6:27b" }, { adapterName: "openai-compat", viewCompacted: true });
		expect(roundPromptTokens(t)).toBe(39_000);
	});

	it("is null for a zero prompt count: an empty usage field, never an empty context", () => {
		expect(roundPromptTokens(turn("op-rpt-0a", 0, { usageInputTokens: 0, model: "gpt-6.2-sol" }, { adapterName: "codex" }))).toBeNull();
		expect(roundPromptTokens(turn("op-rpt-0b", 0, { usageInputTokens: 0, cacheReadTokens: 0, model: "claude-sonnet-5" }, {}))).toBeNull();
	});

	it("is null with no prompt count, with in-stream provider tools, or above what one request can hold", () => {
		expect(roundPromptTokens(turn("op-rpt-4", 0, { usageOutputTokens: 5, model: "qwen3.6:27b" }, { adapterName: "openai-compat" }))).toBeNull();
		expect(roundPromptTokens(turn("op-rpt-5", 0, { usageInputTokens: 900, model: "claude-sonnet-5" }, { observedTools: ["read"] }))).toBeNull();
		expect(roundPromptTokens(turn("op-rpt-6", 0, { usageInputTokens: 50_000_000, model: "claude-sonnet-5" }))).toBeNull();
	});

	it("sizes 'what one request can hold' by the op's billing lane", () => {
		// 300k on sonnet-5: a real prompt on an API key, impossible on the subscription lane.
		const t = turn("op-rpt-7", 0, { usageInputTokens: 300_000, model: "claude-sonnet-5" }, { viewCompacted: false });
		expect(roundPromptTokens(t, "api")).toBe(300_000);
		expect(roundPromptTokens(t, "cli")).toBeNull();
		expect(roundPromptTokens(t)).toBeNull();
	});
});

// Grok and GPT report cached tokens as a slice inside their input
// (promptCachedTokens); the cost ledger priced it all at the full rate, and
// the Usage tab could not tell a cached prompt from an uncached one
// (2026-11-27).
describe("an op's cached tokens, whatever the provider", () => {
	it("aggregates OpenAI-style cached tokens beside the input that holds them", () => {
		const opId = `op-usage-cached-${Date.now()}`;
		cleanup.push(opId);
		insertOpTurn(turn(opId, 0, { model: "grok-4.7", usageInputTokens: 10_000, usageOutputTokens: 50, promptCachedTokens: 6_000 }, { adapterName: "openai-compat" }));
		insertOpTurn(turn(opId, 1, { model: "grok-4.7", usageInputTokens: 20_000, usageOutputTokens: 80, promptCachedTokens: 9_000 }, { adapterName: "openai-compat" }));
		expect(aggregateOpUsage(opId)).toMatchObject({ usageInputTokens: 30_000, promptCachedTokens: 15_000, cacheReadTokens: 0, sawAnyCache: true });
	});

	it("gives every call its whole prompt and cached share in one shape", () => {
		const opId = `op-usage-calls-${Date.now()}`;
		cleanup.push(opId);
		insertOpTurn({ ...turn(opId, 0, { usageInputTokens: 10_000, usageOutputTokens: 50, promptCachedTokens: 6_000 }, { adapterName: "openai-compat" }), toolCallSummary: [{ tool: "read", argsHash: "a1", resultStatus: "ok", durationMs: 5 }] });
		insertOpTurn(turn(opId, 1, fullUsage));
		expect(opCallUsage(opId)).toEqual([
			{ turnIdx: 0, at: "2026-07-07T10:00:00.000Z", promptTokens: 10_000, cachedTokens: 6_000, outputTokens: 50, tools: [{ tool: "read", argsHash: "a1", status: "ok" }] },
			// Anthropic reports cache reads and writes beside the input: the prompt is all three.
			{ turnIdx: 1, at: "2026-07-07T10:00:00.000Z", promptTokens: 42_300, cachedTokens: 40_000, outputTokens: 200, tools: [] },
		]);
		expect(opCallUsage("op-that-does-not-exist")).toEqual([]);
	});
});
