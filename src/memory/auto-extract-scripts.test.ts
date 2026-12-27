/**
 * What a user says about themselves in Russian or Hindi reaches the store as
 * their own statement, and a claim their message does not make does not. The
 * promotion gate and the store are real; only the model call that proposes a
 * fact from the message is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let proposed = "";

vi.mock("../classifiers/identity-extract.js", () => ({
  extractIdentityFactsWithLLM: async (userMessage: string) => ({
    ongoing_state: [proposed],
    evidence_spans: { ongoing_state: [userMessage] },
  }),
}));

const { MemoryIndex } = await import("./index.js");
const { autoExtractAndSave } = await import("./auto-extract.js");

let dir: string;
let memory: InstanceType<typeof MemoryIndex>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "auto-extract-scripts-"));
  memory = new MemoryIndex(dir, { minScore: -1 });
});

afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function savedFrom(userMessage: string, claim: string) {
  proposed = claim;
  await autoExtractAndSave(memory, userMessage, "", "scripts");
  return memory.recallByKind("observation").map((fact) => ({ content: fact.content, provenance: fact.provenance }));
}

describe("a fact taken from a message in another script", () => {
  // [script, what the user said, a fact it states, a fact it does not state]
  const cases: Array<[string, string, string, string]> = [
    ["Russian", "Привет! Я живу в Казани и работаю врачом", "живу в Казани", "живу в Москве"],
    ["Hindi", "नमस्ते, मैं दिल्ली में रहता हूँ", "दिल्ली में रहता हूँ", "मुंबई में रहता हूँ"],
  ];
  for (const [script, said, stated, unstated] of cases) {
    it(`${script}: is stored as the user's statement when they said it`, async () => {
      expect(await savedFrom(said, stated)).toEqual([{ content: stated, provenance: "user_statement" }]);
    });
    it(`${script}: is not stored when they did not`, async () => {
      expect(await savedFrom(said, unstated)).toEqual([]);
    });
  }
});
