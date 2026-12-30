/**
 * An op whose tools really return pictures: each step's calls go through
 * dispatchTools and the chat's own dispatcher (executeToolCalls, shapeMsg, the
 * {text, images} envelope), and the rows are stored the way the turn loop
 * stores them. A test that wrote the rows itself pinned a shape nothing makes,
 * so screenshots were never left out in a real chat (2026-12-29).
 */
import type { Op } from "../../ops/types.js";
import { setSessionProfile } from "../../autonomy/profile-store.js";
import type { ProviderId } from "../../providers/provider-ids.js";
import { applySettings } from "../../settings-apply.js";
import { TOOL_POLICIES } from "../../tool-policy/tool-policies.data.js";
import { screenshotOf } from "../../tool-registry.js";
import type { ScreenShown, ToolDefinition, ToolResult } from "../../types.js";
import { withStubTools } from "../../tool-execution/stub-tool-policy.test-helper.js";
import type { TurnInput } from "../adapter-contract.js";
import type { ReasoningProvider } from "../adapters/row-reasoning.js";
import { makeChatToolDispatcher } from "../chat-tool-dispatcher.js";
import { registerToolDispatcherForOp } from "../runtime.js";
import { appendOpMessage, insertOpTurn } from "../store.js";
import { buildTurnInput } from "./build-input.js";
import { dispatchTools } from "./dispatch-tools.js";

/** One call of a step: the tool, the picture it returns (its bytes are the
 *  name, so a request can be searched for it) and what the picture shows. */
export interface PictureCall {
  tool: string;
  picture?: string;
  screen?: ScreenShown;
  text?: string;
  /** This much text in the result, and none of it in the call. */
  chars?: number;
}

/** The model a provider's op runs on here. */
export const MODEL_OF: Record<ProviderId, string> = {
  anthropic: "claude-opus-5-6",
  "anthropic-api": "claude-opus-5-6",
  codex: "gpt-6.2-sol",
  openai: "gpt-6.2-sol",
  xai: "grok-4.7",
  gemini: "gemini-3.1-pro-preview",
  local: "qwen4:32b",
  "ollama-cloud": "qwen4:480b-cloud",
  custom: "custom-model",
};

/** The base64 a picture named `name` travels as. */
export const bytesOf = (name: string): string => Buffer.from(`picture ${name}.`).toString("base64");

function pictureTool(name: string): ToolDefinition {
  return {
    name,
    description: "",
    parameters: { type: "object", properties: { picture: { type: "string" }, text: { type: "string" }, chars: { type: "number" }, screen: { type: "object" } } },
    execute: async (args: Record<string, unknown>): Promise<ToolResult> => ({
      content: args.chars ? "x".repeat(Number(args.chars)) : String(args.text ?? `${name} ran`),
      ...(typeof args.picture === "string" ? {
        _image: {
          mime: "image/jpeg", b64: bytesOf(args.picture), path: "screen-capture", question: "What is shown?",
          ...(args.screen ? { screen: args.screen as ScreenShown } : {}),
        },
      } : {}),
    }),
  };
}

let seq = 0;

/** What the owner has turned on for a desktop task: the mouse and keyboard. */
export const allowComputerControl = (): Promise<unknown> => applySettings({ enableComputerControl: true });

export class PictureOp {
  readonly op: Op;
  private turn = 0;

  constructor(readonly provider: ProviderId, opts: { model?: string; reasoning?: ReasoningProvider; said?: unknown } = {}) {
    const model = opts.model ?? MODEL_OF[provider];
    this.op = {
      id: `op_pictures_${Date.now()}_${seq++}_${process.pid}`, type: "chat_turn", task: "x", lane: "interactive", model,
      contextPack: { routing: { preferredProvider: provider } },
    } as unknown as Op;
    this.reasoning = opts.reasoning ? { provider: opts.reasoning, model } : undefined;
    // Every tool whose picture is a screen, and one whose picture is a file.
    const tools = [...Object.keys(TOOL_POLICIES).filter((name) => screenshotOf(name)), "view_image"];
    setSessionProfile(`sess-${this.op.id}`, "Autonomous");
    registerToolDispatcherForOp(this.op.id, makeChatToolDispatcher({
      tools: tools.map(pictureTool), toolPolicy: withStubTools(tools), security: undefined as never,
      sessionId: `sess-${this.op.id}`, callContext: "local", opId: this.op.id,
    }));
    this.row(0, "user", opts.said ?? { text: "fill in the form" });
  }

  private readonly reasoning?: { provider: ReasoningProvider; model: string };

  private row(seqInTurn: number, role: "user" | "assistant" | "tool_result", content: unknown): void {
    appendOpMessage({
      messageId: `${role}-${this.op.id}-${this.turn}-${seqInTurn}`, opId: this.op.id, turnIdx: this.turn, seqInTurn,
      role, content, createdAt: new Date(0).toISOString(),
    });
  }

  /** A turn that ends with no reply row: only the harness's own line is stored. */
  silentTurn(chars = 40): void {
    this.row(5, "user", { text: "keep going ".repeat(Math.ceil(chars / 11)), kind: "nudge" });
    this.turn++;
  }

  /** The turn just sent is saved with what the provider counted. */
  measured(input: TurnInput, contextTokens: number): void {
    insertOpTurn({
      opId: this.op.id, turnIdx: this.turn - 1, terminalReason: null, toolCallSummary: [], redirectConsumed: false, createdAt: new Date(0).toISOString(),
      providerState: {
        adapterName: "openai-compat", adapterVersion: "1", providerPayload: { model: this.op.model, usageInputTokens: contextTokens, usageOutputTokens: 0 },
        viewCompacted: input.viewCompacted === true, ...(input.viewShape !== undefined ? { viewShape: input.viewShape } : {}),
      },
    });
  }

  /** The request the next step would send. */
  input(): Promise<TurnInput> {
    return buildTurnInput(this.op, this.turn, null);
  }

  /** One step: the model makes these calls, and their results are stored. */
  async step(...calls: PictureCall[]): Promise<void> {
    const placed = calls.map((c, i) => ({ id: `call_${this.turn}_${i}`, ...c }));
    this.row(10, "assistant", {
      text: `step ${this.turn}`,
      toolCalls: placed.map(({ id, tool, ...args }) => ({ id, name: tool, arguments: JSON.stringify(args) })),
      ...(this.reasoning ? { reasoningPayload: { ...this.reasoning, data: [{ type: "thinking", thinking: `thought ${this.turn}`, signature: `sig ${this.turn}` }] } } : {}),
    });
    const { toolMessages } = await dispatchTools(this.op.id, this.turn, placed.map(({ id, tool, ...args }) => ({ toolCallId: id, tool, args })));
    toolMessages.forEach((m, i) => this.row(11 + i, "tool_result", m.content));
    this.turn++;
  }
}
