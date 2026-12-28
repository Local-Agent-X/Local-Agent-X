// Gemini's request carries the `quote` a memory save rests on. Beside the
// transport because this module is sealed; every other provider's request is
// checked in providers/provider-quote-field.test.ts.
import { expect, it } from "vitest";
import type { MemoryIndex } from "../../memory/index.js";
import { createFactsTools } from "../../memory/tools/facts.js";
import { buildGeminiBody } from "./gemini-native-transport.js";

it("sends remember's quote and quotes, neither required", () => {
  const tools = createFactsTools({} as MemoryIndex).filter((t) => t.name === "remember")
    .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters as Record<string, unknown> }));
  const body = buildGeminiBody({ model: "gemini-test", apiKey: "k", systemPrompt: "", messages: [], tools, signal: new AbortController().signal });
  const [{ functionDeclarations: [remember] }] = body.tools as Array<{ functionDeclarations: Array<{ parameters: { properties: Record<string, unknown>; required?: string[] } }> }>;
  expect(remember.parameters.properties).toMatchObject({ quote: { type: "string" }, quotes: { type: "array", items: { type: "string" } } });
  expect(remember.parameters.required).toBeUndefined();
});
