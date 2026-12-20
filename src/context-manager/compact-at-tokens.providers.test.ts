// "Compact at" in tokens, on every provider. A chat on a 1M window used to
// compact at 90% of it, so it ran to ~1M prompt tokens a call before anything
// was summarized: dollars a message, and every model answers worse as its
// context fills. The token line (default 400K) now binds wherever it comes
// before the percentage, on every provider; a small window keeps the
// percentage. Every provider is listed with its windows, so a new one fails
// here until it is added (AGENTS.md: a model-path change lands for every
// provider).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { contextStatusForTokens } from "./status.js";
import { compactAtPercentFor, compactionTriggers, conversationBudgetShare, toolRoundPruneAtPercent } from "./compaction-policy.js";
import { effectiveContextWindow } from "./effective-window.js";
import { requestBudgetTokens } from "./output-reserve.js";
import { reloadSettings, saveSettings } from "../settings.js";
import { settingSpec, BROADCAST_KEYS } from "../settings-schema.js";

/** A model on each provider, and the transport its window is measured on. */
const MODELS: Record<ProviderId, Array<{ model: string; transport?: "cli" | "api" }>> = {
	anthropic: [{ model: "claude-opus-5-5", transport: "cli" }, { model: "claude-haiku-4-5", transport: "cli" }],
	"anthropic-api": [{ model: "claude-opus-5-5", transport: "api" }],
	codex: [{ model: "gpt-6.2-sol" }, { model: "gpt-5.4-mini" }],
	openai: [{ model: "gpt-6.2-sol" }, { model: "gpt-4o" }],
	xai: [{ model: "grok-4.7" }, { model: "grok-4.3" }],
	gemini: [{ model: "gemini-4-carbon" }],
	cerebras: [{ model: "gpt-oss-120b" }],
	"ollama-cloud": [{ model: "gpt-oss-120b" }],
	local: [{ model: "a-local-model-not-in-the-table" }],
	custom: [{ model: "custom-model" }],
};

let dir: string;
let prevEnv: string | undefined;
beforeEach(() => {
	prevEnv = process.env.LAX_DATA_DIR;
	dir = mkdtempSync(join(tmpdir(), "lax-compact-tokens-"));
	process.env.LAX_DATA_DIR = dir;
	reloadSettings();
});
afterEach(() => {
	if (prevEnv === undefined) delete process.env.LAX_DATA_DIR;
	else process.env.LAX_DATA_DIR = prevEnv;
	rmSync(dir, { recursive: true, force: true });
	reloadSettings();
});

/** The prompt size at which a model's context first reads "compact". */
function compactsAt(model: string, transport?: "cli" | "api"): number {
	const budget = requestBudgetTokens(model, effectiveContextWindow(model, transport));
	let lo = 0;
	let hi = budget;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (contextStatusForTokens(mid, model, transport).shouldCompact) hi = mid;
		else lo = mid + 1;
	}
	return lo;
}

describe("compact at 400K tokens or 90% of the window, whichever comes first, on every provider", () => {
	it("lists every provider", () => {
		expect(Object.keys(MODELS).sort()).toEqual([...PROVIDER_IDS].sort());
	});

	for (const id of PROVIDER_IDS) {
		for (const { model, transport } of MODELS[id]) {
			it(`${id} / ${model}`, () => {
				const budget = requestBudgetTokens(model, effectiveContextWindow(model, transport));
				const at = compactsAt(model, transport);
				// Never later than either line (one point of rounding).
				expect(at).toBeLessThanOrEqual(Math.min(400_000, budget * 0.9) + budget * 0.01);
				if (budget * 0.9 > 420_000) {
					// A big window: the token line binds, near 400K.
					expect(at).toBeGreaterThan(380_000);
					expect(at).toBeLessThanOrEqual(405_000);
				} else {
					// A window too small for the token line: the percentage, as before.
					expect(at).toBeGreaterThanOrEqual(Math.floor(budget * 0.89));
				}
			});
		}
	}
});

describe("the bands under the token line", () => {
	it("on a 1M window: tool output stubbed past ~200K, folded between messages at ~300K, compacted at ~400K, forced at ~450K", () => {
		const window = 1_000_000;
		expect(compactAtPercentFor(window)).toBe(40);
		expect(compactionTriggers(window)).toEqual({ warningAt: 30, compactAt: 40, criticalAt: 45 });
		expect(conversationBudgetShare(window)).toBe(0.3);
		expect(toolRoundPruneAtPercent(window)).toBe(20);
	});

	it("a 300K or 500K choice moves the line; 0 leaves the percentage alone", () => {
		saveSettings({ compactAtTokens: 300_000 });
		expect(compactAtPercentFor(1_000_000)).toBe(30);
		saveSettings({ compactAtTokens: 500_000 });
		expect(compactAtPercentFor(1_000_000)).toBe(50);
		saveSettings({ compactAtTokens: 0 });
		expect(compactAtPercentFor(1_000_000)).toBe(90);
		expect(compactionTriggers(1_000_000)).toEqual({ warningAt: 75, compactAt: 90, criticalAt: 95 });
	});

	it("an out-of-range value is ignored and the 400K default holds", () => {
		for (const v of [50_000, 5_000_000, "400000", null]) {
			saveSettings({ compactAtTokens: v });
			expect(compactAtPercentFor(1_000_000)).toBe(40);
		}
	});

	it("the setting validates its range, takes 0, and broadcasts a change to open tabs", () => {
		const spec = settingSpec("compactAtTokens");
		expect(spec?.owner).toBe("agent");
		for (const ok of [0, 300_000, 400_000, 500_000]) expect(spec?.validate.safeParse(ok).success).toBe(true);
		for (const bad of [50_000, 3_000_000, "400000", 400_000.5]) expect(spec?.validate.safeParse(bad).success).toBe(false);
		expect(BROADCAST_KEYS.has("compactAtTokens")).toBe(true);
	});
});
