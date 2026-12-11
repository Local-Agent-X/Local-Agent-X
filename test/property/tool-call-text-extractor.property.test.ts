// Property tests for the text tool-call extractor used when a local model
// (Qwen via Ollama / LM Studio) leaks its call into `content` instead of
// `tool_calls`.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { extractToolCallsFromText } from "../../src/canonical-loop/adapters/tool-call-text-extractor.js";

// Fixed seed so CI runs are reproducible; FC_SEED / FC_NUM_RUNS widen a local sweep.
const FC_PARAMS = {
  seed: Number(process.env.FC_SEED ?? 20261211),
  numRuns: Number(process.env.FC_NUM_RUNS ?? 200),
};

const TOOLS = new Set(["browser", "read", "write", "bash", "edit"]);
const toolName = fc.constantFrom(...TOOLS);

// JSON-safe argument objects: string keys, scalar or shallow values.
// Backticks are kept out here: inline code inside an argument string is a
// known failure, pinned separately by the skipped tests at the bottom.
const noTick = (s: string) => !s.includes("`");
const jsonScalar = fc.oneof(
  fc.string({ maxLength: 20 }).filter(noTick),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
);
const argsObject = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 8 }).filter((k) => k !== "__proto__" && noTick(k)),
  fc.oneof(jsonScalar, fc.array(jsonScalar, { maxLength: 3 })),
  { maxKeys: 4 },
);

const whitespace = fc.stringMatching(/^[ \t\n]{0,6}$/);
// Trailing chatter a model tends to add after a call. Kept free of braces,
// brackets, angle brackets and backticks so it can't form call syntax itself.
const chatter = fc.stringMatching(/^[A-Za-z0-9 .,!?'\n-]{0,40}$/);

function envelope(name: string, args: Record<string, unknown>): string {
  return JSON.stringify({ name, arguments: args });
}

describe("extractToolCallsFromText (property)", () => {
  it("never throws on arbitrary strings and always returns a well-formed result", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.json()), (text) => {
        const r = extractToolCallsFromText(text, TOOLS);
        expect(Array.isArray(r.toolCalls)).toBe(true);
        expect(typeof r.remainingText).toBe("string");
        for (const c of r.toolCalls) {
          expect(TOOLS.has(c.name)).toBe(true);
          expect(() => JSON.parse(c.arguments)).not.toThrow();
        }
      }),
      FC_PARAMS,
    );
  });

  it("never throws on strings built from call-syntax fragments", () => {
    const fragment = fc.constantFrom(
      "{", "}", "[", "]", '"', "\\", "```", "```json\n", "<tool_call>", "</tool_call>",
      "<function=bash>", "</function>", "<invoke name=\"bash\">", "<parameter name=\"command\">",
      "</parameter>", "[TOOL_CALL]", "[/TOOL_CALL]", "<|channel|>", " to=bash ", "<|message|>",
      '"name"', ":", '"bash"', ",", '"arguments"', "\n", " ", "ls", "None", "<execute_tool>",
    );
    fc.assert(
      fc.property(fc.array(fragment, { maxLength: 30 }).map((xs) => xs.join("")), (text) => {
        expect(() => extractToolCallsFromText(text, TOOLS)).not.toThrow();
      }),
      FC_PARAMS,
    );
  });

  it("round-trips a well-formed envelope", () => {
    fc.assert(
      fc.property(toolName, argsObject, (name, args) => {
        const r = extractToolCallsFromText(envelope(name, args), TOOLS);
        expect(r.toolCalls).toHaveLength(1);
        expect(r.toolCalls[0].name).toBe(name);
        expect(JSON.parse(r.toolCalls[0].arguments)).toEqual(args);
        expect(r.remainingText).toBe("");
      }),
      FC_PARAMS,
    );
  });

  it("round-trips a <tool_call> wrapped call (Qwen's native format)", () => {
    fc.assert(
      fc.property(toolName, argsObject, (name, args) => {
        const r = extractToolCallsFromText(`<tool_call>\n${envelope(name, args)}\n</tool_call>`, TOOLS);
        expect(r.toolCalls).toHaveLength(1);
        expect(r.toolCalls[0].name).toBe(name);
        expect(JSON.parse(r.toolCalls[0].arguments)).toEqual(args);
      }),
      FC_PARAMS,
    );
  });

  it("extracts the same call regardless of whitespace, code fences, wrapper or trailing text", () => {
    const wrap = fc.constantFrom<(body: string) => string>(
      (b) => b,
      (b) => "```json\n" + b + "\n```",
      (b) => "```\n" + b + "\n```",
      (b) => `<tool_call>\n${b}\n</tool_call>`,
      (b) => "```json\n<tool_call>" + b + "</tool_call>\n```",
    );
    fc.assert(
      fc.property(toolName, argsObject, wrap, whitespace, whitespace, chatter, (name, args, w, lead, gap, tail) => {
        const text = lead + w(envelope(name, args)) + gap + tail;
        const r = extractToolCallsFromText(text, TOOLS);
        expect(r.toolCalls).toHaveLength(1);
        expect(r.toolCalls[0].name).toBe(name);
        expect(JSON.parse(r.toolCalls[0].arguments)).toEqual(args);
        // The call's bytes are gone; only the chatter is left.
        expect(r.remainingText).not.toContain('"arguments"');
        if (tail.trim() === "") expect(r.remainingText).toBe("");
      }),
      FC_PARAMS,
    );
  });

  it("never promotes a call to a tool that was not offered", () => {
    const foreign = fc.stringMatching(/^[a-z_]{1,12}$/).filter((n) => !TOOLS.has(n) && n !== "browser");
    fc.assert(
      fc.property(foreign, argsObject, (name, args) => {
        const r = extractToolCallsFromText(envelope(name, args), new Set(["read"]));
        expect(r.toolCalls.every((c) => c.name === "read")).toBe(true);
      }),
      FC_PARAMS,
    );
  });

  // Inline code inside an argument string (a write whose content says "run
  // `npm test`") is masked as a code span before parsing.
  const withInlineCode = fc
    .tuple(fc.stringMatching(/^[a-z ]{0,10}$/), fc.stringMatching(/^[a-z ]{1,10}$/), fc.stringMatching(/^[a-z ]{0,10}$/))
    .map(([a, code, b]) => `${a}\`${code}\`${b}`);

  // Minimal counterexample: {"name":"browser","arguments":{"` ":[],"`!":[]}}
  // -> no call. Cause: findJsonObjects(maskCodeSpans(working)) at
  // src/canonical-loop/adapters/tool-call-text-extractor.ts:127.
  it.skip("BUG: drops a naked envelope whose argument string contains inline code", () => {
    fc.assert(
      fc.property(withInlineCode, (content) => {
        const r = extractToolCallsFromText(envelope("write", { path: "a.md", content }), TOOLS);
        expect(r.toolCalls).toHaveLength(1);
        expect(JSON.parse(r.toolCalls[0].arguments).content).toBe(content);
      }),
      FC_PARAMS,
    );
  });

  // Minimal counterexample: <tool_call>{"name":"write","arguments":{"content":"`a`"}}</tool_call>
  // -> promoted with content "\u0000\u0000\u0000". Cause: the candidate is read
  // from the masked text, scanSource(maskCodeSpans(text)) at
  // src/canonical-loop/adapters/tool-call-text-syntaxes.ts:98.
  it.skip("BUG: a <tool_call> argument containing inline code is promoted with NUL bytes", () => {
    fc.assert(
      fc.property(withInlineCode, (content) => {
        const text = `<tool_call>${envelope("write", { path: "a.md", content })}</tool_call>`;
        const r = extractToolCallsFromText(text, TOOLS);
        expect(r.toolCalls).toHaveLength(1);
        expect(JSON.parse(r.toolCalls[0].arguments).content).toBe(content);
      }),
      FC_PARAMS,
    );
  });

  it("leaves prose without call syntax untouched", () => {
    fc.assert(
      fc.property(chatter, (text) => {
        const r = extractToolCallsFromText(text, TOOLS);
        expect(r.toolCalls).toHaveLength(0);
        expect(r.remainingText).toBe(text);
      }),
      FC_PARAMS,
    );
  });
});
