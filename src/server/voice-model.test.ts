// The spoken voice turn must run on the provider's FAST tier, not the chat
// model. Regression: voice inherited gpt-5.6-sol (a reasoning model) and spent
// 13-16s thinking before the first spoken token.
import { describe, it, expect } from "vitest";
import { resolveVoiceModel, voiceMaxTokens, warmLocalVoiceModel } from "./voice-model.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";

// getSetting stub factory — returns the given voiceModel value (or undefined).
function settings(voiceModel?: string) {
	return <T,>(key: string): T | undefined =>
		(key === "voiceModel" ? (voiceModel as unknown as T) : undefined);
}

describe("resolveVoiceModel", () => {
	it("routes each provider to its OWN declared fast tier by default", () => {
		const none = settings(undefined);
		expect(resolveVoiceModel("codex", "gpt-5.6-sol", none)).toBe("gpt-6-luna");
		expect(resolveVoiceModel("openai", "gpt-5.6", none)).toBe("gpt-4o-mini");
		expect(resolveVoiceModel("gemini", "gemini-3.1-pro-preview", none)).toBe("gemini-3.5-flash-lite");
		expect(resolveVoiceModel("anthropic", "claude-opus-5", none)).toBe("claude-sonnet-5-5");
	});

	// Every provider, so a new one fails here until its voice talker is decided.
	// A talker is declared only where it was measured on real voice turns
	// (Claude: Sonnet 5.5 answered in 0.6-1.5 s where Opus 5.5 took 3-10 s,
	// 2026-12-16); the others talk on their declared fast tier, and a provider
	// with a dynamic catalog and no fast tier keeps the chat model.
	it("names the talker for every provider", () => {
		const CHAT = "the-chat-model";
		const expected: Record<ProviderId, string> = {
			anthropic: "claude-sonnet-5-5",
			"anthropic-api": "claude-sonnet-5-5",
			codex: "gpt-6-luna",
			openai: "gpt-4o-mini",
			xai: "grok-4.20-0309-non-reasoning",
			gemini: "gemini-3.5-flash-lite",
			local: CHAT,
			"ollama-cloud": CHAT,
			custom: CHAT,
		};
		expect(Object.keys(expected).sort()).toEqual([...PROVIDER_IDS].sort());
		for (const id of PROVIDER_IDS) {
			expect(resolveVoiceModel(id, CHAT, settings(undefined)), id).toBe(expected[id]);
		}
	});

	it("does not pin voice to one provider — the provider is kept, only the model swaps", () => {
		// The chat provider is whatever the user selected; the fast model is
		// that provider's tier, never a fixed cross-provider default.
		expect(resolveVoiceModel("xai", "grok-4.5", settings(undefined))).not.toBe("gpt-5.4-mini");
	});

	it("an explicit voiceModel setting pins that exact model", () => {
		expect(resolveVoiceModel("codex", "gpt-5.6-sol", settings("gpt-5.4-mini"))).toBe("gpt-5.4-mini");
		expect(resolveVoiceModel("anthropic", "claude-opus-5", settings("claude-sonnet-5"))).toBe("claude-sonnet-5");
	});

	it("voiceModel = 'chat'/'same' opts out — keeps the (slow) chat model", () => {
		expect(resolveVoiceModel("codex", "gpt-5.6-sol", settings("chat"))).toBe("gpt-5.6-sol");
		expect(resolveVoiceModel("codex", "gpt-5.6-sol", settings("same"))).toBe("gpt-5.6-sol");
	});

	it("a provider with no declared fast tier falls through to the chat model", () => {
		// local / ollama-cloud have a dynamic catalog and no static backgroundModel.
		expect(resolveVoiceModel("local", "llama3.1:8b", settings(undefined))).toBe("llama3.1:8b");
	});

	it("unreadable settings never throw — falls back to the fast tier", () => {
		const boom = <T,>(_key: string): T | undefined => { throw new Error("settings gone"); };
		expect(resolveVoiceModel("codex", "gpt-5.6-sol", boom)).toBe("gpt-6-luna");
	});
});

describe("voiceMaxTokens", () => {
	it("keeps the tight cap for a local runtime, where a degenerate model can loop", () => {
		expect(voiceMaxTokens("local")).toBe(600);
	});

	it("gives a hosted model no cap of its own, as a typed turn has none", () => {
		for (const p of ["anthropic", "anthropic-api", "codex", "openai", "xai", "gemini"] as const) {
			expect(voiceMaxTokens(p)).toBeUndefined();
		}
	});
});

// A cold qwen4 load took 19 s before a call's first turn could start (2026-12-16).
describe("warmLocalVoiceModel", () => {
  const settings = (o: Record<string, string>) => <T,>(k: string) => o[k] as T | undefined;

  it("loads the local model voice will talk on, when the call opens", () => {
    const warmed: string[] = [];
    expect(warmLocalVoiceModel(settings({ provider: "local", model: "qwen4:35b-a3b-q4_K_M" }), (m) => warmed.push(m))).toBe("qwen4:35b-a3b-q4_K_M");
    expect(warmed).toEqual(["qwen4:35b-a3b-q4_K_M"]);
  });

  it("reads a stored \"ollama\" as local", () => {
    expect(warmLocalVoiceModel(settings({ provider: "ollama", model: "llama3:8b" }), () => {})).toBe("llama3:8b");
  });

  it("loads the pinned voice model instead of the chat model", () => {
    const warmed: string[] = [];
    warmLocalVoiceModel(settings({ provider: "local", model: "qwen4:35b-a3b-q4_K_M", voiceModel: "qwen3:8b" }), (m) => warmed.push(m));
    expect(warmed).toEqual(["qwen3:8b"]);
  });

  it("loads nothing for a hosted provider or with no model set", () => {
    const warmed: string[] = [];
    expect(warmLocalVoiceModel(settings({ provider: "anthropic", model: "claude-opus-5-5" }), (m) => warmed.push(m))).toBeNull();
    expect(warmLocalVoiceModel(settings({ provider: "local" }), (m) => warmed.push(m))).toBeNull();
    expect(warmed).toEqual([]);
  });
});
