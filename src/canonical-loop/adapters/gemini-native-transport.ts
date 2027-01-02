// Gemini native transport — owns the HTTP/SSE call to Google's
// generateContent API. Structurally the Gemini analog of codex-transport.ts /
// anthropic-transport.ts: it takes the shared TransportMessage[]/TransportTool[]
// envelope and yields TransportEvents the adapter consumes.
//
// Why native, not the OpenAI-compat endpoint: Gemini's compat shim
// nondeterministically returns empty STOP completions on tool-laden requests
// (a known Google bug — no client-side fix works). The native generateContent
// API is Google's first-class function-calling surface and doesn't have it.
//
// Wire shape (v1beta):
//   POST /v1beta/models/{model}:streamGenerateContent?alt=sse&key={key}
//   { systemInstruction, contents[], tools:[{functionDeclarations}], toolConfig,
//     generationConfig:{temperature, thinkingConfig} }
//   SSE frames: each `data:` line is a partial GenerateContentResponse whose
//   candidates[0].content.parts[] carry {text} | {functionCall} | {thought,text}.

import type { TransportMessage, TransportTool, TransportEvent } from "./anthropic/types.js";
import { toGeminiTools } from "../../providers/shared/tool-shape.js";
import { PROVIDER_SEARCH_TOOL, searchesOnProvider, withoutLaxSearch } from "../../providers/provider-web-search.js";
import { imagesToOpenAIParts } from "./images-to-openai-parts.js";
import { providerErrorFieldsOf, readErrorBody } from "../../provider-error.js";
import { refuseCloudModelSend } from "../../session/private-session.js";

/** Google Search grounding: Gemini's own web search (providers/provider-web-search.ts),
 *  sent beside the function declarations. A grounded reply says so in its
 *  candidate's groundingMetadata, which is how its search is reported. */
export const GEMINI_SEARCH_TOOL = { googleSearch: {} } as const;

/** Models whose API refused Google Search beside function declarations (a
 *  400): Google documents the pairing for Gemini 3 and 4, but it was never
 *  checked live on generateContent from here, so a refusal is not a broken
 *  turn: that request is sent again once with LAX's web_search, and when that
 *  one is taken the model keeps LAX's search for the rest of the process. */
const searchRefusedBy = new Set<string>();

export const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

export interface GeminiNativeRequest {
  model: string;
  apiKey: string;
  systemPrompt: string;
  messages: TransportMessage[];
  tools: TransportTool[];
  signal: AbortSignal;
  temperature?: number;
  /**
   * When true, the request carries generationConfig.thinkingConfig:
   * {includeThoughts:true} so Gemini streams "thought" parts. Callers derive
   * it from the provider registry (isReasoningModel("gemini", model) —
   * chat-runner/register-adapter.ts, provider-adapter-factory.ts); it does NOT read the canonical
   * reasoning_effort, and no thinking budget is set.
   */
  thinking?: boolean;
  forcedToolChoice?: { type: "tool"; name: string };
}

// Gemini streams a "thought" part during reasoning; the adapter maps this to a
// heartbeat (keeps the idle watchdog alive) rather than rendering it. Distinct
// from the shared TransportEvent so the shared union stays provider-agnostic.
// `done` also carries the thought signature of each function call that had one,
// by call id, for the adapter to keep on the assistant row (row-reasoning.ts).
export type GeminiTransportEvent = TransportEvent | { type: "thinking"; delta?: string } | GeminiDoneEvent;
type GeminiDoneEvent = Omit<Extract<TransportEvent, { type: "done" }>, "usage"> & { usage?: GeminiUsage; thoughtSignatures?: GeminiCallSignatures };

/** One request's tokens as Google bills them. */
export interface GeminiUsage {
  /** The whole prompt, its cached part included. */
  inputTokens: number;
  /** The reply and the thinking before it: both are billed as output. */
  outputTokens: number;
  /** The part of inputTokens read from Google's cache; absent when not reported. */
  cachedTokens?: number;
}

/** generateContent's UsageMetadata, the fields that are billed (its API
 *  reference, read 2027-01-01). Thoughts are counted beside the candidates,
 *  not in them. Gemini 4 bills cache writes from 2027-01-12 and no field
 *  reports how many tokens were written, so they are not recorded. */
interface GeminiUsageMetadata {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}

function geminiUsage(um: GeminiUsageMetadata): GeminiUsage {
  return {
    inputTokens: um.promptTokenCount ?? 0,
    outputTokens: (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0),
    ...(um.cachedContentTokenCount !== undefined ? { cachedTokens: um.cachedContentTokenCount } : {}),
  };
}

/**
 * Thought signatures (Gemini 3; rules checked 2026-11-13 against Google's
 * thought-signatures guide): the first function call of each step carries one,
 * and it must come back on that call, in its own part, unchanged, for every
 * step of the current turn — the turn starts at the latest user content that is
 * not a function response — or the request is refused (400). A call the API
 * did not sign (history from another model, a payload over the replay cap)
 * takes the documented placeholder instead. Text-part signatures are optional
 * and are not kept: returning one means splitting the row's text into the
 * parts it streamed in.
 */
export type GeminiCallSignatures = Record<string, string>;
export const SKIP_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";
const VALIDATES_SIGNATURES = /^gemini-(?:[3-9]|\d{2,})/i;

export interface GeminiNativeTransport {
  stream(req: GeminiNativeRequest): AsyncIterable<GeminiTransportEvent>;
}

// ── Schema → Gemini OpenAPI subset ────────────────────────────────────────
// Gemini schema normalization and the functionDeclarations wire envelope are
// owned by providers/shared/tool-shape.ts and shared with prompt telemetry.
// ── Message → Gemini contents ─────────────────────────────────────────────
type Part = Record<string, unknown>;
type Content = { role: "user" | "model"; parts: Part[] };

function dataUrlToInline(url: string): Part | null {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (!m) return null;
  return { inlineData: { mimeType: m[1], data: m[2] } };
}

export function toGeminiContents(messages: TransportMessage[], model?: string): Content[] {
  const contents = geminiContents(messages);
  if (model && VALIDATES_SIGNATURES.test(model)) signCurrentTurn(contents);
  return contents;
}

/** Every model step of the current turn must lead its calls with a signed
 *  one; a step whose first call has none gets the placeholder. */
function signCurrentTurn(contents: Content[]): void {
  let turnStart = 0;
  contents.forEach((c, i) => {
    if (c.role === "user" && !c.parts.every((p) => "functionResponse" in p)) turnStart = i + 1;
  });
  for (const c of contents.slice(turnStart)) {
    if (c.role !== "model") continue;
    const first = c.parts.find((p) => "functionCall" in p);
    if (first && typeof first.thoughtSignature !== "string") first.thoughtSignature = SKIP_SIGNATURE_VALIDATOR;
  }
}

function geminiContents(messages: TransportMessage[]): Content[] {
  // tool_result rows carry only toolCallId; Gemini's functionResponse needs the
  // function NAME. Resolve it from the assistant tool_calls earlier in history.
  const idToName = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.toolCalls) for (const tc of m.toolCalls) idToName.set(tc.id, tc.name);
  }

  const contents: Content[] = [];
  for (const m of messages) {
    if (m.role === "system") continue; // → systemInstruction
    if (m.role === "user") {
      const parts: Part[] = [];
      if (m.images && m.images.length > 0) {
        // Adapter over the CANONICAL image-row converter (images-to-openai-
        // parts.ts — the same one the anthropic/codex/openai-compat transports
        // funnel through), so /uploads file reading, the no-empty-text rule,
        // the unreadable-attachment note, and the on-disk path hint have one
        // source of truth. Pre-fix this branch inlined only data: urls —
        // null for the "/uploads/<f>" refs user attachments actually carry —
        // so a caption-less photo row collapsed to {text:""}: the image was
        // DROPPED and the row became the exact empty-text class the
        // 2026-08-31 400 campaign is about, on the Gemini path.
        for (const p of imagesToOpenAIParts(m.content, m.images)) {
          if (p.type === "text") { parts.push({ text: p.text }); continue; }
          const inline = dataUrlToInline(p.image_url.url);
          if (inline) parts.push(inline);
        }
      } else if (m.content) {
        parts.push({ text: m.content });
      }
      // Last-resort placeholder for a row with neither text nor images —
      // unreachable when any image was requested: the converter yields an
      // image part or a non-empty failure note for every ref.
      if (parts.length === 0) parts.push({ text: "" });
      contents.push({ role: "user", parts });
      continue;
    }
    if (m.role === "assistant") {
      const parts: Part[] = [];
      if (m.content) parts.push({ text: m.content });
      const signatures = (m.reasoningPayload ?? {}) as GeminiCallSignatures;
      for (const tc of m.toolCalls ?? []) {
        let args: unknown = {};
        try { args = tc.arguments ? JSON.parse(tc.arguments) : {}; } catch { args = {}; }
        const sig = signatures[tc.id];
        parts.push({ functionCall: { name: tc.name, args }, ...(typeof sig === "string" ? { thoughtSignature: sig } : {}) });
      }
      if (parts.length === 0) parts.push({ text: "" });
      contents.push({ role: "model", parts });
      continue;
    }
    if (m.role === "tool") {
      const name = idToName.get(m.toolCallId ?? "") ?? m.toolCallId ?? "tool";
      let response: unknown;
      try { response = JSON.parse(m.content); } catch { response = { result: m.content }; }
      if (!response || typeof response !== "object") response = { result: response };
      contents.push({ role: "user", parts: [{ functionResponse: { name, response } }] });
      continue;
    }
  }
  return contents;
}

export function buildGeminiBody(req: GeminiNativeRequest): Record<string, unknown> {
  // A turn that searches on Google's own search sends it in LAX's web_search's place.
  const providerSearch = !searchRefusedBy.has(req.model) && searchesOnProvider("gemini", req.tools.map((t) => t.name));
  const body: Record<string, unknown> = {
    contents: toGeminiContents(req.messages, req.model),
    generationConfig: {
      temperature: req.temperature ?? 0.7,
      ...(req.thinking ? { thinkingConfig: { includeThoughts: true } } : {}),
    },
  };
  if (req.systemPrompt) body.systemInstruction = { parts: [{ text: req.systemPrompt }] };
  const tools = providerSearch ? withoutLaxSearch(req.tools) : req.tools;
  if (providerSearch) body.tools = [...(tools.length > 0 ? toGeminiTools(tools) : []), GEMINI_SEARCH_TOOL];
  if (tools.length > 0) {
    if (!providerSearch) body.tools = toGeminiTools(tools);
    body.toolConfig = req.forcedToolChoice
      ? { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [req.forcedToolChoice.name] } }
      : { functionCallingConfig: { mode: "AUTO" } };
  }
  return body;
}

let synthId = 0;

export function defaultGeminiNativeTransport(): GeminiNativeTransport {
  return {
    async *stream(req: GeminiNativeRequest): AsyncIterable<GeminiTransportEvent> {
      refuseCloudModelSend("The chat model", { provider: "gemini", model: req.model });
      const url = `${GEMINI_BASE}/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(req.apiKey)}`;
      let res: Response;
      try {
        const send = () => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(buildGeminiBody(req)), signal: req.signal });
        const withSearch = searchesOnProvider("gemini", req.tools.map((t) => t.name)) && !searchRefusedBy.has(req.model);
        res = await send();
        if (res.status === 400 && withSearch) {
          await res.text().catch(() => "");
          searchRefusedBy.add(req.model);
          res = await send();
          // Refused without the search too: the 400 was about something else.
          if (!res.ok) searchRefusedBy.delete(req.model);
        }
      } catch (e) {
        yield { type: "error", code: "transport_exception", message: (e as Error).message, retryable: false, ...providerErrorFieldsOf(e) };
        yield { type: "done" };
        return;
      }
      if (!res.ok || !res.body) {
        // retryable:false, as from every transport: transport-retry retries
        // in the call from the status and the message, which therefore leads
        // with the status (an HTTP/2 reply has no status text, and the body
        // may be empty). A true flag would also re-queue the op (transport-retry.ts).
        // Google sends no Retry-After on a 429: the wait rides the body's
        // RetryInfo ("retryDelay": "7s"), and the code is error.status
        // ("RESOURCE_EXHAUSTED"); readErrorBody reads both.
        const { text, fields } = await readErrorBody(res);
        yield { type: "error", code: `http_${res.status}`, message: `HTTP ${res.status}: ${text.slice(0, 500) || res.statusText}`, retryable: false, ...(res.ok ? {} : fields) };
        yield { type: "done" };
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let stopReason: string | undefined;
      let usageMetadata: GeminiUsageMetadata | undefined;
      const signatures: GeminiCallSignatures = {};
      let grounded = false;

      const handleFrame = function* (json: string): Generator<GeminiTransportEvent> {
        let obj: {
          candidates?: Array<{ content?: { parts?: Part[] }; finishReason?: string; groundingMetadata?: { webSearchQueries?: string[] } }>;
          promptFeedback?: { blockReason?: string };
          usageMetadata?: GeminiUsageMetadata;
        };
        try { obj = JSON.parse(json); } catch { return; }
        const cand = obj.candidates?.[0];
        for (const part of cand?.content?.parts ?? []) {
          if ((part as { thought?: boolean }).thought) { const tt = (part as { text?: unknown }).text; yield { type: "thinking", delta: typeof tt === "string" ? tt : undefined }; continue; }
          if (typeof (part as { text?: unknown }).text === "string") {
            const t = (part as { text: string }).text;
            if (t.length > 0) yield { type: "text", delta: t };
            continue;
          }
          const fc = (part as { functionCall?: { name: string; args?: unknown } }).functionCall;
          if (fc) {
            synthId = (synthId + 1) % 1_000_000;
            const id = `gem_${Date.now().toString(36)}_${synthId.toString(36)}`;
            const sig = (part as { thoughtSignature?: unknown }).thoughtSignature;
            if (typeof sig === "string") signatures[id] = sig;
            yield { type: "tool_call", id, name: fc.name, arguments: JSON.stringify(fc.args ?? {}) };
          }
        }
        // Google ran its own search for this reply: reported once, with what it searched for.
        if (cand?.groundingMetadata && !grounded) {
          grounded = true;
          const queries = (cand.groundingMetadata as { webSearchQueries?: unknown }).webSearchQueries;
          yield { type: "tool_observed", name: PROVIDER_SEARCH_TOOL, ...(Array.isArray(queries) && queries.length > 0 ? { arguments: JSON.stringify({ queries }) } : {}) };
        }
        if (cand?.finishReason) stopReason = cand.finishReason;
        // A prompt blocked before generation comes back with NO candidates,
        // only promptFeedback.blockReason (SAFETY, PROHIBITED_CONTENT, …).
        // Report it as the stop so the adapter's refusal mapping sees it.
        else if (!cand && obj.promptFeedback?.blockReason) stopReason = obj.promptFeedback.blockReason;
        // Each frame's counts are running totals, and a frame may leave one out.
        if (obj.usageMetadata) usageMetadata = { ...usageMetadata, ...obj.usageMetadata };
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          // Gemini SSE uses CRLF line endings; strip CR so frame splitting on
          // the blank-line boundary ("\n\n") works regardless of \r\n vs \n.
          buf += decoder.decode(value, { stream: true }).replace(/\r/g, "");
          // SSE frames are separated by a blank line; each carries one `data:` line.
          let nl: number;
          while ((nl = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, nl);
            buf = buf.slice(nl + 2);
            const line = frame.split("\n").find(l => l.startsWith("data:"));
            if (line) yield* handleFrame(line.slice(5).trim());
          }
        }
      } catch (e) {
        yield { type: "error", code: "stream_exception", message: (e as Error).message, retryable: false, ...providerErrorFieldsOf(e) };
      }
      yield { type: "done", stopReason, ...(usageMetadata ? { usage: geminiUsage(usageMetadata) } : {}), ...(Object.keys(signatures).length > 0 ? { thoughtSignatures: signatures } : {}) };
    },
  };
}
