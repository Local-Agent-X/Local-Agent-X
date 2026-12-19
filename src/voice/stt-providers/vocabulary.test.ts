// Every cloud speech-to-text sends the names it was told to expect, in the field its
// API reads. The table is keyed by every provider name, so a new one fails to compile
// until it says how it takes them. local-whisper (sherpa-onnx's offline Whisper) takes
// no prompt and has no setVocabulary (whisper-stream.ts says why).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WhisperTranscriber } from "../whisper-stream.js";
import type { SttProviderName } from "./types.js";
import { createGroqTranscriber } from "./groq.js";
import { createMistralTranscriber } from "./mistral.js";
import { createOpenAITranscriber } from "./openai.js";
import { CONTEXT_BIAS_MAX, PROMPT_LEAD, PROMPT_TAIL, VOCABULARY_PROMPT_MAX_CHARS, vocabularyPrompt } from "./vocabulary.js";

const NAMES = ["Claude Code", "qBittorrent", "Teamfight Tactics"];

const CLOUD: Record<Exclude<SttProviderName, "local-whisper">, {
  make: () => WhisperTranscriber;
  sent: (form: FormData) => unknown;
  want: unknown;
}> = {
  openai: { make: () => createOpenAITranscriber({ apiKey: "k" }), sent: (f) => f.get("prompt"), want: PROMPT_LEAD + NAMES.join(", ") + PROMPT_TAIL },
  groq: { make: () => createGroqTranscriber({ apiKey: "k" }), sent: (f) => f.get("prompt"), want: PROMPT_LEAD + NAMES.join(", ") + PROMPT_TAIL },
  mistral: { make: () => createMistralTranscriber({ apiKey: "k" }), sent: (f) => f.getAll("context_bias"), want: NAMES },
};

afterEach(() => { vi.unstubAllGlobals(); });

function captureForms(): FormData[] {
  const forms: FormData[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: FormData }) => {
    forms.push(init.body);
    return new Response(JSON.stringify({ text: "open qBittorrent" }), { status: 200 });
  }));
  return forms;
}

describe("cloud speech-to-text vocabulary", () => {
  it.each(Object.keys(CLOUD) as Array<keyof typeof CLOUD>)("%s sends the names it was given", async (name) => {
    const forms = captureForms();
    const t = CLOUD[name].make();
    await t.transcribe(new Int16Array(1600));
    t.setVocabulary!(NAMES);
    await t.transcribe(new Int16Array(1600));
    const empty = CLOUD[name].sent(forms[0]);
    expect(empty === null || (Array.isArray(empty) && empty.length === 0)).toBe(true);
    expect(CLOUD[name].sent(forms[1])).toEqual(CLOUD[name].want);
  });
});

describe("vocabularyPrompt", () => {
  it("keeps whole names under the cap, likeliest first", () => {
    const names = Array.from({ length: 200 }, (_, i) => `Application ${i}`);
    const p = vocabularyPrompt(names);
    expect(p.length).toBeLessThanOrEqual(VOCABULARY_PROMPT_MAX_CHARS);
    expect(p.startsWith(`${PROMPT_LEAD}Application 0, Application 1,`)).toBe(true);
    expect(p.endsWith(PROMPT_TAIL)).toBe(true);
    expect(p.slice(PROMPT_LEAD.length, -PROMPT_TAIL.length).split(", ").every((n) => names.includes(n))).toBe(true);
  });

  it("is empty for no names", () => {
    expect(vocabularyPrompt([])).toBe("");
  });

  it("Mistral's list stops at its limit", async () => {
    const forms = captureForms();
    const t = createMistralTranscriber({ apiKey: "k" });
    t.setVocabulary!(Array.from({ length: CONTEXT_BIAS_MAX + 20 }, (_, i) => `n${i}`));
    await t.transcribe(new Int16Array(1600));
    expect(forms[0].getAll("context_bias")).toHaveLength(CONTEXT_BIAS_MAX);
  });
});
