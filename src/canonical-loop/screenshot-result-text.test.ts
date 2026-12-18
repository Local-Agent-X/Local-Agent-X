// A picture tool's own text reaches the model on every provider.
//
// shapeMsg once replaced a single-image result's text with "Image loaded: …",
// so a computer look lost the action's outcome, the focused window and the
// frame line that space:"screenshot" clicks are measured in, and qwen4 on a
// two-monitor desktop guessed coordinates and opened File Explorer six times
// (2026-12-17). The result here goes the real way: the tool's result through
// shapeMsg, the dispatcher's {text, images} envelope, then each provider's
// converter. Every provider is listed with its converter: a new one fails
// until it is added.
import { describe, expect, it } from "vitest";
import type { ToolCallContext } from "../tool-execution/context.js";
import type { CanonicalMessage } from "./contract-types.js";
import { PROVIDERS } from "../providers/registry.js";
import { shapeMsg } from "../tool-execution/audit-tool-call.js";
import { canonicalToTransport } from "./adapters/canonical-to-transport.js";
import { canonicalToChatParam } from "./adapters/openai-compat/canonical-to-chat-param.js";

type Converter = "canonical-to-transport" | "canonical-to-chat-param";
const CONVERTER: Record<keyof typeof PROVIDERS, Converter> = {
  anthropic: "canonical-to-transport",
  "anthropic-api": "canonical-to-transport",
  codex: "canonical-to-transport",
  gemini: "canonical-to-transport",
  openai: "canonical-to-chat-param",
  xai: "canonical-to-chat-param",
  cerebras: "canonical-to-chat-param",
  local: "canonical-to-chat-param",
  "ollama-cloud": "canonical-to-chat-param",
  custom: "canonical-to-chat-param",
} as Record<keyof typeof PROVIDERS, Converter>;

const LOOK_TEXT = 'Pressed win+e.\nFocused window: "Home - File Explorer" on monitor index 1.\nScreenshot 1280x720 of monitor index 1';

/** The canonical view after a look: the call, and its result as the dispatcher stores it. */
function viewAfterLook(): CanonicalMessage[] {
  const ctx = {
    tc: { id: "c1", name: "computer", arguments: "{}" },
    result: { content: LOOK_TEXT, _image: { mime: "image/jpeg", b64: "QUJD", path: "screen-capture", question: "The screen after this action." } },
    msgs: [],
  } as unknown as ToolCallContext;
  shapeMsg(ctx);
  const text = String(ctx.msgs[0].content);
  return [
    { messageId: "u1", role: "user", content: { text: "open explorer" } },
    { messageId: "a1", role: "assistant", content: { text: "", toolCalls: [{ id: "c1", name: "computer", arguments: "{}" }] } },
    { messageId: "r1", role: "tool_result", content: { toolCallId: "c1", result: { text, images: [{ mime: "image/jpeg", b64: "QUJD" }] } } },
  ] as unknown as CanonicalMessage[];
}

function toolRowText(converter: Converter): string {
  const view = viewAfterLook();
  const rows = converter === "canonical-to-transport"
    ? canonicalToTransport(view, undefined, new Set(["computer"]))
    : canonicalToChatParam(view, undefined, new Set(["computer"]));
  const tool = (rows as Array<{ role: string; content: unknown }>).find((r) => r.role === "tool");
  return typeof tool?.content === "string" ? tool.content : JSON.stringify(tool?.content);
}

describe("a screenshot result's text reaches every provider", () => {
  for (const id of Object.keys(PROVIDERS) as Array<keyof typeof PROVIDERS>) {
    it(`${id}`, () => {
      expect(CONVERTER[id], `${id} has no converter listed`).toBeDefined();
      const text = toolRowText(CONVERTER[id]);
      expect(text).toContain("Pressed win+e.");
      expect(text).toContain('Focused window: "Home - File Explorer" on monitor index 1.');
      expect(text).toContain("Screenshot 1280x720 of monitor index 1");
    });
  }
});
