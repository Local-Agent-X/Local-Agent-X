import { describe, expect, it } from "vitest";
import {
  createPromptTelemetry,
  formatPromptTelemetry,
  measurePromptSection,
  remeasurePromptTelemetry,
} from "./prompt-telemetry.js";
import { estimateTokens } from "./context-manager/token-estimation.js";
import type { ToolDefinition } from "./types.js";

describe("prompt telemetry", () => {
  it("records sizes and counts without retaining prompt content", () => {
    const secretText = "private prompt text";
    const telemetry = createPromptTelemetry({
      profile: "full",
      provider: "local",
      model: "small-model",
      prompt: secretText,
      tools: [{ name: "read", description: "Read a file", parameters: {} }],
      allToolCount: 4,
      historyMessageCount: 3,
      sections: [measurePromptSection("core", "static", secretText)],
    });

    expect(telemetry.characters).toBe(secretText.length);
    expect(telemetry.utf8Bytes).toBe(Buffer.byteLength(secretText, "utf8"));
    expect(telemetry.loadedToolCount).toBe(1);
    expect(telemetry.deferredToolCount).toBe(3);
    expect(telemetry.historyMessageCount).toBe(3);
    expect(JSON.stringify(telemetry)).not.toContain(secretText);
    expect(JSON.stringify(telemetry)).not.toContain("Read a file");
  });

  it.each([
    {
      provider: "xai", authSource: "oauth", format: "openai-chat",
      expected: [{
        type: "function",
        function: {
          name: "memory_search", description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string", format: "uri" } },
            required: ["path", "missing"],
            additionalProperties: false,
          },
        },
      }],
    },
    {
      provider: "anthropic", authSource: "env", format: "anthropic-api",
      expected: [{
        name: "memory_search", description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string", format: "uri" } },
          required: ["path", "missing"],
          additionalProperties: false,
        },
        cache_control: { type: "ephemeral" },
      }],
    },
    {
      provider: "codex", authSource: "oauth", format: "codex-responses",
      expected: [{
        type: "function", name: "memory_search", description: "Read a file", strict: false,
        parameters: {
          type: "object",
          properties: { path: { type: "string", format: "uri" } },
          required: ["path", "missing"],
          additionalProperties: false,
        },
      }],
    },
    {
      provider: "gemini", authSource: "env", format: "gemini-native",
      expected: [{
        functionDeclarations: [{
          name: "memory_search", description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        }],
      }],
    },
  ])("measures the exact $format provider wire shape", ({ provider, authSource, format, expected }) => {
    const tool: ToolDefinition = {
      name: "memory_search",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string", format: "uri" } },
        required: ["path", "missing"],
        additionalProperties: false,
      },
      execute: async () => ({ content: "" }),
      effect: { class: "read-only", operationKey: "internal-operation-key" },
      readOnly: true,
      concurrencySafe: true,
      audiences: ["main-chat", "spawned-agent"],
    };
    const telemetry = createPromptTelemetry({
      profile: "full",
      provider,
      model: "small-model",
      authSource,
      prompt: "prompt",
      tools: [tool],
      allToolCount: 1,
      historyMessageCount: 0,
      sections: [],
    });

    expect(telemetry.toolSchemaFormat).toBe(format);
    expect(telemetry.toolSchemaEstimatedTokens).toBe(estimateTokens(JSON.stringify(expected)));
    expect(JSON.stringify(telemetry)).not.toContain("internal-operation-key");
  });

  // C6a. The anthropic+oauth+direct-HTTP lane is the one that pays the biggest
  // tool-schema bill and it used to report null, because
  // toProviderToolSchemaPayload() returns null for anthropic-dynamic on the
  // theory that the CLI subprocess owns the definitions. With the CLI transport
  // hidden (the shipped default) that theory is false: streamViaAPI sets
  // body.tools unconditionally. These two tests pin the wire, not the theory.
  describe("Anthropic subscription dispatch", () => {
    const tools = [{
      name: "memory_search", description: "Read a file",
      parameters: { type: "object", properties: {} },
    }];
    const telemetryFor = (format?: "anthropic-dynamic" | "anthropic-cli-managed") =>
      createPromptTelemetry({
        profile: "full", provider: "anthropic", model: "claude-test", authSource: "oauth",
        toolSchemaFormat: format,
        prompt: "prompt", tools, allToolCount: 1, historyMessageCount: 0, sections: [],
      });

    it("measures the schemas that direct-HTTP OAuth actually sends", () => {
      const telemetry = telemetryFor();
      const onTheWire = [{
        // toOAuthWireName renames the billing-classifier fingerprint tools.
        name: "lax_memory_search", description: "Read a file",
        input_schema: { type: "object", properties: {} },
        cache_control: { type: "ephemeral" },
      }];

      expect(telemetry.toolSchemaFormat).toBe("anthropic-dynamic");
      expect(telemetry.toolSchemaEstimatedTokens)
        .toBe(estimateTokens(JSON.stringify(onTheWire)));
      expect(telemetry.toolSchemaEstimatedTokens).not.toBeNull();
      // Measured, never retained.
      expect(JSON.stringify(telemetry)).not.toContain("Read a file");
    });

    it("measures anthropic-cli-managed too, since it also lands on direct HTTP", () => {
      expect(telemetryFor("anthropic-cli-managed").toolSchemaEstimatedTokens)
        .toBe(telemetryFor().toolSchemaEstimatedTokens);
    });

    it("reports null ONLY when the hidden CLI transport is actually re-enabled", () => {
      const prior = process.env.LAX_ANTHROPIC_CLI_TRANSPORT;
      process.env.LAX_ANTHROPIC_CLI_TRANSPORT = "1";
      try {
        expect(telemetryFor().toolSchemaEstimatedTokens).toBeNull();
        expect(telemetryFor("anthropic-cli-managed").toolSchemaEstimatedTokens).toBeNull();
      } finally {
        if (prior === undefined) delete process.env.LAX_ANTHROPIC_CLI_TRANSPORT;
        else process.env.LAX_ANTHROPIC_CLI_TRANSPORT = prior;
      }
    });
  });

  it("records zero schema tokens when the provider sends no tools field", () => {
    const telemetry = createPromptTelemetry({
      profile: "full", provider: "local", model: "small-model", prompt: "prompt",
      tools: [], allToolCount: 4, historyMessageCount: 0, sections: [],
    });

    expect(telemetry.toolSchemaFormat).toBe("openai-chat");
    expect(telemetry.toolSchemaEstimatedTokens).toBe(0);
  });

  it("remeasures the final dispatch without retaining appended content", () => {
    const basePrompt = "base prompt";
    const appended = "private canary and turn context";
    const baseline = createPromptTelemetry({
      profile: "full",
      provider: "local",
      model: "small-model",
      prompt: basePrompt,
      tools: [
        { name: "read", description: "Read", parameters: {} },
        { name: "write", description: "Write", parameters: {} },
      ],
      allToolCount: 4,
      historyMessageCount: 2,
      sections: [measurePromptSection("core", "static", basePrompt)],
    });

    const telemetry = remeasurePromptTelemetry({
      baseline,
      prompt: basePrompt + appended,
      tools: [{ name: "read", description: "Read", parameters: {} }],
      historyMessageCount: 5,
      appendedSection: { id: "chat-augmentations", type: "dynamic", text: appended, spentOn: "system_prompt" },
    });

    expect(telemetry.characters).toBe((basePrompt + appended).length);
    expect(telemetry.loadedToolCount).toBe(1);
    expect(telemetry.deferredToolCount).toBe(3);
    expect(telemetry.historyMessageCount).toBe(5);
    expect(telemetry.sections.at(-1)?.id).toBe("chat-augmentations");
    expect(JSON.stringify(telemetry)).not.toContain(appended);
  });

  it("formats one log line: system and tool costs, counts, and the largest sections by size, no content", () => {
    const secret = "do not log this prompt text";
    const telemetry = createPromptTelemetry({
      profile: "full",
      provider: "anthropic",
      model: "claude-opus-5-5",
      prompt: secret + "x".repeat(700),
      tools: [{ name: "read", description: "Read a file", parameters: {} }],
      allToolCount: 10,
      historyMessageCount: 1,
      sections: [
        measurePromptSection("core-identity/delegation", "static", "d".repeat(700)),
        measurePromptSection("tool-guidance", "static", "t".repeat(1400)),
        measurePromptSection("file-access", "dynamic", secret),
      ],
    });
    const line = formatPromptTelemetry("aider-grade-school", telemetry);
    expect(line).toMatch(/^\[prompt\] sess=aider-grade-school ~\d+ tok system \+ ~\d+ tok tools \(1 loaded, 9 deferred\)/);
    expect(line).toContain(`largest: tool-guidance ${estimateTokens("t".repeat(1400))}, delegation ${estimateTokens("d".repeat(700))}`);
    expect(line).not.toContain(secret);
  });
});
