/**
 * Per-op token-usage aggregation — the shared seam read by both the soak
 * telemetry sink (soak-metrics.ts) and the live cost ledger writer
 * (cost-recording.ts).
 *
 * Sums `providerPayload.{usageInputTokens,usageOutputTokens,cacheReadTokens,
 * cacheCreateTokens}` across ALL op_turns (multi-round ops regularly hit 2-5
 * rounds, and reading only the latest turn loses earlier rounds' tokens), and
 * resolves the model from `op.contextPack.routing.preferredModel` ?? the last
 * turn's `providerPayload.model`.
 *
 * Pure: never writes, never throws. On any read failure it returns zeros with
 * `sawAnyUsage`/`sawAnyCache` false — matching soak's defensive posture, so a
 * corrupt op_turn can never break an op's terminal path.
 */
import { readOp } from "../ops/op-store.js";
import { readOpTurns } from "./store.js";
import type { OpTurnRow } from "./types.js";
import { ANTHROPIC_ADAPTER_NAME } from "./adapters/anthropic/types.js";
import { effectiveContextWindow, type AnthropicBillingLane } from "../context-manager/effective-window.js";

export interface OpUsageAggregate {
	usageInputTokens: number;
	usageOutputTokens: number;
	cacheReadTokens: number;
	cacheCreateTokens: number;
	/** OpenAI-style cached tokens (Grok, GPT): a slice INSIDE usageInputTokens,
	 *  where Anthropic's cacheReadTokens are reported beside it. */
	promptCachedTokens: number;
	model: string | null;
	sawAnyUsage: boolean;
	sawAnyCache: boolean;
}

export function aggregateOpUsage(opId: string): OpUsageAggregate {
	let usageInputTokens = 0;
	let usageOutputTokens = 0;
	let cacheReadTokens = 0;
	let cacheCreateTokens = 0;
	let promptCachedTokens = 0;
	let sawAnyUsage = false;
	let sawAnyCache = false;
	let model: string | null = null;

	try {
		const turns = readOpTurns(opId);
		for (const t of turns) {
			const ps = t.providerState;
			const payload = ps?.providerPayload as Record<string, unknown> | undefined;
			if (payload) {
				const ui = payload.usageInputTokens;
				const uo = payload.usageOutputTokens;
				const cr = payload.cacheReadTokens;
				const cc = payload.cacheCreateTokens;
				const pc = payload.promptCachedTokens;
				if (typeof ui === "number") { usageInputTokens += ui; sawAnyUsage = true; }
				if (typeof uo === "number") { usageOutputTokens += uo; sawAnyUsage = true; }
				if (typeof cr === "number") { cacheReadTokens += cr; sawAnyCache = true; }
				if (typeof cc === "number") { cacheCreateTokens += cc; sawAnyCache = true; }
				if (typeof pc === "number") { promptCachedTokens += pc; sawAnyCache = true; }
			}
		}

		// Model resolution: routing's preferredModel wins, else the last
		// turn's recorded providerPayload.model. Mirrors soak's resolution.
		const op = readOp(opId);
		model = (op?.contextPack?.routing as Record<string, unknown> | undefined)?.preferredModel as string | undefined
			// The last valid row of the walk above is the latest turn: no second walk.
			?? (turns[turns.length - 1]?.providerState?.providerPayload as Record<string, unknown> | undefined)?.model as string | undefined
			?? null;
	} catch {
		// Defensive: a corrupt op_turn or missing op must not break the
		// caller's terminal path. Fall through with zeros / nulls.
		return {
			usageInputTokens: 0,
			usageOutputTokens: 0,
			cacheReadTokens: 0,
			cacheCreateTokens: 0,
			promptCachedTokens: 0,
			model: null,
			sawAnyUsage: false,
			sawAnyCache: false,
		};
	}

	return {
		usageInputTokens,
		usageOutputTokens,
		cacheReadTokens,
		cacheCreateTokens,
		promptCachedTokens,
		model,
		sawAnyUsage,
		sawAnyCache,
	};
}

/** One model call of an op, in one shape whatever the provider reported. */
export interface OpCallUsage {
	turnIdx: number;
	/** When the call was committed (ISO). */
	at: string;
	/** The whole prompt the call sent: on Anthropic, input plus cache reads and
	 *  writes (reported beside it); elsewhere the input, cached slice included. */
	promptTokens: number;
	/** How much of that prompt came from the provider's cache. */
	cachedTokens: number;
	outputTokens: number;
	/** The tools the call asked for, each with its arguments' hash, so a repeat
	 *  of the same call with the same arguments shows without the arguments. */
	tools: Array<{ tool: string; argsHash: string; status: string }>;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Every model call of an op, in order: what explains its cost. Never throws;
 *  an op it cannot read has no calls. */
export function opCallUsage(opId: string): OpCallUsage[] {
	try {
		return readOpTurns(opId).map((t) => {
			const p = (t.providerState?.providerPayload ?? {}) as Record<string, unknown>;
			const anthropicCache = num(p.cacheReadTokens) + num(p.cacheCreateTokens);
			return {
				turnIdx: t.turnIdx,
				at: t.createdAt,
				promptTokens: num(p.usageInputTokens) + anthropicCache,
				cachedTokens: num(p.cacheReadTokens) + num(p.promptCachedTokens),
				outputTokens: num(p.usageOutputTokens),
				tools: (t.toolCallSummary ?? []).map((c) => ({ tool: c.tool, argsHash: c.argsHash, status: String(c.resultStatus ?? "") })),
			};
		});
	} catch {
		return [];
	}
}

export interface LastTurnUsage {
	/** turn_idx of the most recent turn that recorded provider usage. */
	turnIdx: number;
	/**
	 * input + cache-read + cache-creation + output of that turn's response —
	 * the full context size AS OF that response (not cumulative billing;
	 * that's aggregateOpUsage's job).
	 */
	contextTokens: number;
	/**
	 * The shape of the view that turn was sent (ProviderStateEnvelope.viewShape;
	 * "" for the op's rows as stored). The count sizes a later view only when
	 * that view has this shape (turn-loop/compact-history.ts).
	 */
	viewShape: string;
}

/** The adapters whose prompt count is the whole prompt, cached part included.
 *  Names, not imports: the adapters sit above this module. op-usage.test.ts
 *  pins them to the adapters' own constants, for every provider. */
export const WHOLE_PROMPT_INPUT: ReadonlySet<string> = new Set(["openai-compat", "codex", "gemini-native"]);

/**
 * Real context size at the LAST turn that recorded usage, for the
 * anchor-plus-estimate context sizing in compact-history.ts. Pure and
 * non-throwing like aggregateOpUsage: any read failure → null (caller
 * falls back to the pure estimate).
 *
 * Anthropic's input_tokens EXCLUDES the cached prefix, so the cache fields are
 * added. Every other adapter's prompt count INCLUDES it (WHOLE_PROMPT_INPUT),
 * so there the context is input + output. Until 2026-12-27 those were refused,
 * and a local model's tool loop was sized by characters alone: twelve emails
 * full of links read as 71k tokens and were 106k. The anchor is refused (null →
 * pure-estimate fallback) when any of these honesty conditions fail:
 *
 *  - an adapter this does not know: what its counts cover is unknown.
 *  - cutOffContinuations: the reply took several requests, and the last one's
 *    prompt already holds part of the summed output.
 *  - viewCompacted is not an explicit boolean: the stamp (turn-loop commit)
 *    doubles as an era marker. Rows without it predate reliable recording —
 *    store audit found pre-marker tool-LESS rows carrying cumulative usage
 *    (op_memory_consolidation_4974b9544ccf4b56, claude-haiku-4-5: tool-less
 *    turns at 245k/286k/201k against a 200k window; worst case
 *    op_chat_turn_1e3cd8be27e949ed t0 = 3,032,073 with no observedTools),
 *    because observedTools recording only began 2026-06-26.
 *  - viewCompacted === true with no viewShape: the request behind this usage
 *    was a reshaped view no later view can be matched to; anchoring it
 *    against a view of another shape under-sizes the context and freezes
 *    compaction one turn after it fired. With a shape the reading is
 *    returned, and the caller uses it only for a view of that shape: refusing
 *    every reshaped turn left an op on the characters estimate from its first
 *    stubbed tool result on, and that estimate read a code-heavy view 30% low
 *    (282k for 401k real, 2026-12-24).
 *  - observedTools present: the CLI-proxy path ran tools in-stream, and its
 *    terminal result frame reports usage summed ACROSS those iterations, not
 *    the last request (op_chat_turn_544d968972fc456f t0, claude-opus-4-8,
 *    observedTools=2: 323k total for a plain chat turn). Post-marker
 *    tool-less turns satisfy the per-request identity — e.g.
 *    op_chat_turn_98d6d78d88a3465a total(t1)=141,877 ≈ cacheRead(t2)=141,728.
 *  - cache fields missing (Anthropic): "absent" is not "0". Old rows and the pre-cache-
 *    capture HTTP path omit them; treating that as zero would silently drop
 *    the cached prefix (the bulk of the context) from the anchor.
 *  - contextTokens above the EFFECTIVE context window for the op's billing
 *    lane (or model unresolvable): physically impossible for one request
 *    — some upstream call multiplied the count. The window is the lane-
 *    aware effective one (effective-window.ts), so on the Anthropic
 *    subscription lane a 1M-rated model still clamps at the lane's measured
 *    ceiling — a larger sum there is a cumulative overcount, not a valid
 *    single request. Backstop for any future cumulative row that slips past
 *    the era marker (CLI-internal retries/auto-compaction making unnamed
 *    calls). Exactly-at-window is plausible and anchors. `transport` is the
 *    op's lane (resolve-transport.ts opAnthropicTransport); omitted → the
 *    subscription lane, the smaller window.
 *
 * Residual (accepted): a post-marker tool-less turn whose transport made
 * hidden extra requests summing BELOW the window would still anchor and
 * overcount once — compaction then fires early, the compacted turn is
 * stamped, and the next turn falls back to the pure estimate. Bounded, and
 * strictly better than the always-pure-estimate status quo.
 */
export function lastTurnUsage(opId: string, transport: AnthropicBillingLane = "cli"): LastTurnUsage | null {
	try {
		const turns = readOpTurns(opId);
		for (let i = turns.length - 1; i >= 0; i--) {
			const turn = turns[i];
			const ps = turn.providerState;
			const payload = ps?.providerPayload as Record<string, unknown> | undefined;
			if (!payload) continue;
			const input = payload.usageInputTokens;
			const output = payload.usageOutputTokens;
			// Not the anchoring turn unless it recorded usage at all (turns
			// that died before the provider responded record none — keep
			// scanning backward past those).
			if (typeof input !== "number" && typeof output !== "number") continue;
			// This IS the last usage-bearing turn. Refusals below return null
			// outright — an earlier turn's usage predates even more history and
			// the honest fallback is the whole-view estimate.
			const wholePrompt = WHOLE_PROMPT_INPUT.has(ps.adapterName);
			if (!wholePrompt && ps.adapterName !== ANTHROPIC_ADAPTER_NAME) return null;
			if (payload.cutOffContinuations) return null;
			if (typeof ps.viewCompacted !== "boolean") return null; // pre-marker era
			if (ps.viewCompacted && typeof ps.viewShape !== "string") return null;
			if ((turn.observedTools?.length ?? 0) > 0) return null;
			const cacheRead = wholePrompt ? 0 : payload.cacheReadTokens;
			const cacheCreate = wholePrompt ? 0 : payload.cacheCreateTokens;
			if (
				typeof input !== "number" || typeof output !== "number" ||
				typeof cacheRead !== "number" || typeof cacheCreate !== "number"
			) return null;
			const contextTokens = input + cacheRead + cacheCreate + output;
			// Plausibility clamp: the turn's own recorded model, no defaulting.
			const model = payload.model;
			if (typeof model !== "string" || model.length === 0) return null;
			// Size against the EFFECTIVE window for the op's billing lane, not the
			// API-rated one: on the Anthropic subscription lane a single request
			// can't exceed the lane's measured ceiling even for a 1M-rated model,
			// so a larger sum is a cumulative overcount and must not anchor.
			if (contextTokens > effectiveContextWindow(model, transport)) return null;
			return { turnIdx: turn.turnIdx, contextTokens, viewShape: ps.viewShape ?? "" };
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * The prompt the provider counted for ONE round — what the context meter
 * shows after each tool round. Unlike lastTurnUsage (a compaction anchor), a
 * compacted view is exactly what the model saw, so it counts. Anthropic's
 * input_tokens excludes the cached prefix, so the cache fields are added
 * back; OpenAI-style prompt_tokens already includes it. Null when the round
 * recorded no prompt count, when the provider ran tools in-stream (the CLI
 * path reports usage summed across those requests), or when the count is
 * larger than one request can be on the op's billing lane (`transport`,
 * omitted → the subscription lane).
 */
export function roundPromptTokens(turn: OpTurnRow, transport: AnthropicBillingLane = "cli"): number | null {
	const payload = turn.providerState?.providerPayload as Record<string, unknown> | undefined;
	const input = payload?.usageInputTokens;
	if (typeof input !== "number" || (turn.observedTools?.length ?? 0) > 0) return null;
	const cached = turn.providerState.adapterName === ANTHROPIC_ADAPTER_NAME
		? [payload?.cacheReadTokens, payload?.cacheCreateTokens].reduce<number>((sum, t) => sum + (typeof t === "number" ? t : 0), 0)
		: 0;
	const model = payload?.model;
	const tokens = input + cached;
	// A request always carries a system prompt, so a zero count is a usage
	// field the provider left empty, not an empty context: taken as a
	// measurement it reset the meter from 60K to "0% 0K" mid-turn (2026-12-03).
	if (tokens <= 0) return null;
	if (typeof model === "string" && tokens > effectiveContextWindow(model, transport)) return null;
	return tokens;
}

/** One round's tokens as the provider counted them: the prompt, cached
 *  parts included, plus the output. Anthropic reports cache reads and writes
 *  BESIDE its input count, so they are added; OpenAI-style providers (Codex,
 *  GPT, Grok, Ollama, local) report cached tokens as a slice INSIDE input
 *  (`promptCachedTokens`), and Gemini's input already holds them, so neither
 *  is added again (the same split cost-recording.ts bills on). */
export function roundTokensOf(payload: Record<string, unknown> | null | undefined): number {
  if (!payload) return 0;
  const n = (k: string) => { const v = payload[k]; return typeof v === "number" && v > 0 ? v : 0; };
  return n("usageInputTokens") + n("cacheReadTokens") + n("cacheCreateTokens") + n("usageOutputTokens");
}
