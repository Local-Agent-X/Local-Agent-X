/**
 * What each provider is really sent of a task's screenshots. The rows come
 * from the real dispatcher (screenshot-op.test-helper.ts) and the bytes from
 * each provider's own converters. Every provider is listed with when its old
 * screenshots go and the wires it is sent on: a new one fails until it is.
 */
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { setAriRequired } from "../../ari-kernel/state.js";
import { convertMessages } from "../../anthropic-client/request.js";
import { buildCliPrompt } from "../../anthropic-client/stream-cli/prompt-builder.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import { toOllamaMessages } from "../../providers/adapters/ollama-native-request.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { TurnInput } from "../adapter-contract.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { imagesToOpenAIParts } from "../adapters/images-to-openai-parts.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { replayableReasoning, type ReasoningProvider } from "../adapters/row-reasoning.js";
import { readOpMessages } from "../store.js";
import { _resetScreenshotPins, SUPERSEDED_SCREENSHOT_NOTE } from "./supersede-screenshots.js";
import { _resetPrunedBoundaries } from "./prune-tool-rounds.js";
import { allowComputerControl, bytesOf, MODEL_OF, PictureOp } from "./screenshot-op.test-helper.js";

/** Transport rows as the hosted transports hand them on, thinking in place. */
const rowsWith = (provider: ReasoningProvider, model: string) => (input: TurnInput): ChatCompletionMessageParam[] =>
  canonicalToTransport(input.messages, undefined, undefined, undefined, replayableReasoning(input.messages, provider, model)).map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "", content: m.content };
    if (m.role === "user" && m.images) return { role: "user", content: imagesToOpenAIParts(m.content, m.images) } as ChatCompletionMessageParam;
    return {
      role: m.role, content: m.content,
      ...(m.toolCalls ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } })) } : {}),
      ...(m.reasoningPayload ? { _thinking: m.reasoningPayload } : {}),
    } as ChatCompletionMessageParam;
  });

type Wire = (input: TurnInput) => unknown[];
const claude: Wire = (input) => convertMessages(rowsWith("anthropic", MODEL_OF.anthropic)(input));
const codex: Wire = (input) => convertMessagesToInput(rowsWith("codex", MODEL_OF.codex)(input)) as unknown[];
const gemini: Wire = (input) => toGeminiContents(canonicalToTransport(input.messages, undefined));
const chatCompletions: Wire = (input) => canonicalToChatParam(input.messages, undefined);
const ollamaNative: Wire = (input) => toOllamaMessages("", canonicalToChatParam(input.messages, undefined));

/** `at-once`: only the newest screenshot is ever sent. `batched`: old ones go
 *  together, once that pays for the re-read. `with-rewrites`: old ones stay
 *  until the history is rewritten for another reason. */
const LANES: Record<ProviderId, { drops: "at-once" | "batched" | "with-rewrites"; wires: Record<string, Wire> }> = {
  anthropic: { drops: "with-rewrites", wires: { messages: claude } },
  "anthropic-api": { drops: "with-rewrites", wires: { messages: claude } },
  codex: { drops: "batched", wires: { responses: codex } },
  openai: { drops: "batched", wires: { chat: chatCompletions } },
  xai: { drops: "batched", wires: { chat: chatCompletions } },
  gemini: { drops: "batched", wires: { contents: gemini } },
  local: { drops: "at-once", wires: { chat: chatCompletions, ollama: ollamaNative } },
  "ollama-cloud": { drops: "at-once", wires: { chat: chatCompletions, ollama: ollamaNative } },
  custom: { drops: "at-once", wires: { chat: chatCompletions } },
};
const REASONING_OF: Partial<Record<ProviderId, ReasoningProvider>> = { anthropic: "anthropic", "anthropic-api": "anthropic", codex: "codex", gemini: "gemini" };

const shot = (n: number) => bytesOf(`shot-${n}`);
/** Which of the first `count` screenshots a request carries. */
const carried = (request: unknown, count: number): number[] => {
  const sent = JSON.stringify(request);
  return Array.from({ length: count }, (_, i) => i).filter((i) => sent.includes(shot(i)));
};
const upTo = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const isPrefix = (a: unknown[], b: unknown[]) => JSON.stringify(b.slice(0, a.length)) === JSON.stringify(a);

async function desktopTask(provider: ProviderId, steps: number): Promise<{ task: PictureOp; inputs: TurnInput[] }> {
  const task = new PictureOp(provider, { reasoning: REASONING_OF[provider] });
  const inputs = [await task.input()];
  for (let n = 0; n < steps; n++) {
    await task.step({ tool: n % 2 ? "computer" : "screen_capture", picture: `shot-${n}`, screen: { id: "monitor 0" } });
    inputs.push(await task.input());
  }
  return { task, inputs };
}

beforeAll(async () => { setAriRequired(false); await allowComputerControl(); });
afterAll(() => setAriRequired(true));
beforeEach(() => { _resetScreenshotPins(); _resetPrunedBoundaries(); });

describe("the screenshots each provider is sent", () => {
  it("covers every provider", () => {
    expect(Object.keys(LANES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  const each = PROVIDER_IDS.flatMap((p) => Object.entries(LANES[p]?.wires ?? {}).map(([name, wire]) => [p, name, wire] as const));

  it.each(each.filter(([p]) => LANES[p].drops === "at-once"))("%s (%s): only the newest, from the next step on", async (provider, _name, wire) => {
    const { inputs } = await desktopTask(provider, 5);
    inputs.forEach((input, n) => expect(carried(wire(input), 5), `after ${n} steps`).toEqual(n === 0 ? [] : [n - 1]));
    expect(JSON.stringify(wire(inputs[5]))).toContain(SUPERSEDED_SCREENSHOT_NOTE);
    expect(JSON.stringify(wire(inputs[5]))).toContain("screen_capture ran");
  });

  it.each(each.filter(([p]) => LANES[p].drops === "at-once"))("%s (%s): each request repeats the last one up to the previous screenshot", async (provider, _name, wire) => {
    const { inputs } = await desktopTask(provider, 5);
    for (let n = 2; n < inputs.length; n++) {
      const before = wire(inputs[n - 1]), after = wire(inputs[n]);
      // Everything up to the call that took the picture dropped now.
      const lastCall = before.findIndex((row) => JSON.stringify(row).includes(`step ${n - 2}`));
      expect(lastCall).toBeGreaterThan(0);
      expect(isPrefix(before.slice(0, lastCall + 1), after), `step ${n}`).toBe(true);
    }
  });

  it.each(each.filter(([p]) => LANES[p].drops === "batched"))("%s (%s): old ones go together, and every request between two batches repeats the last", async (provider, _name, wire) => {
    const { inputs } = await desktopTask(provider, 26);
    const requests = inputs.map(wire);
    const batches: number[] = [];
    for (let n = 1; n < requests.length; n++) {
      if (isPrefix(requests[n - 1], requests[n])) continue;
      batches.push(n);
      expect(carried(requests[n], 26), `the batch at step ${n}`).toEqual([n - 1]);
    }
    expect(batches).toEqual([12, 23]); // eleven old ones waiting each time
  });

  it.each(each.filter(([p]) => LANES[p].drops === "with-rewrites"))("%s (%s): every request repeats the last, and all thinking goes back", async (provider, _name, wire) => {
    const { inputs } = await desktopTask(provider, 26);
    const requests = inputs.map(wire);
    for (let n = 1; n < requests.length; n++) expect(isPrefix(requests[n - 1], requests[n]), `step ${n}`).toBe(true);
    expect(carried(requests[26], 26)).toEqual(upTo(0, 26));
    for (const n of upTo(0, 26)) expect(JSON.stringify(requests[26])).toContain(`"thought ${n}"`);
  });

  it("the Claude command-line lane is sent no picture at all, and the same text", async () => {
    const { inputs } = await desktopTask("anthropic", 3);
    const prompt = buildCliPrompt({ systemPrompt: "s", messages: rowsWith("anthropic", MODEL_OF.anthropic)(inputs[3]), mode: "tools" as never, tools: [] });
    expect(carried(prompt, 3)).toEqual([]);
  });

  it("a Claude model that does not tie its thinking to the rows before it takes batches", async () => {
    const task = new PictureOp("anthropic", { model: "claude-opus-5" });
    for (let n = 0; n < 12; n++) await task.step({ tool: "computer", picture: `shot-${n}`, screen: { id: "monitor 0" } });
    expect(carried(claude(await task.input()), 12)).toEqual([11]);
  });

  it.each(PROVIDER_IDS)("%s: the saved rows keep every picture", async (provider) => {
    const { task } = await desktopTask(provider, 13);
    expect(carried(readOpMessages(task.op.id), 13)).toEqual(upTo(0, 13));
  });

  it.each(PROVIDER_IDS)("%s: after a restart the next request is the same bytes", async (provider) => {
    const { task, inputs } = await desktopTask(provider, 14);
    _resetScreenshotPins();
    for (const wire of Object.values(LANES[provider].wires)) expect(JSON.stringify(wire(await task.input()))).toBe(JSON.stringify(wire(inputs[14])));
  });
});
