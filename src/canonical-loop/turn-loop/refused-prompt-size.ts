/**
 * How many tokens an over-window refusal says the request was, or undefined
 * when it does not say. It is the one exact count there is of a request the
 * model never read, so the retry is sized by it (compact-history.ts).
 */
const SAYS_SIZE: readonly RegExp[] = [
  // Ollama, LM Studio, llama.cpp: "request (35892 tokens) exceeds the available context size (8192 tokens)"
  /\brequest \(([\d,]+) tokens\)/i,
  // Ollama's other forms: "the input length (9000 tokens) exceeds the context length (8192)"
  /\binput length \(([\d,]+) tokens\) exceeds/i,
  // Anthropic: "prompt is too long: 210000 tokens > 200000 maximum"; Ollama: "The prompt is too long: 9000, model maximum context length: 8192"
  /\bprompt is too long: ([\d,]+)/i,
  // OpenAI: "your messages resulted in 9000 tokens"
  /\bresulted in ([\d,]+) tokens/i,
  // vLLM: "you requested 9000 tokens (8000 in the messages, 1000 in the completion)"
  /\(([\d,]+) in the messages\b/i,
  // Gemini: "The input token count (1200000) exceeds the maximum"
  /\binput token count \(([\d,]+)\)/i,
  // LAX's own preflight: "Request needs ~65,721 tokens"
  /\bRequest needs ~([\d,]+) tokens/,
];

export function refusedPromptTokens(message: string): number | undefined {
  for (const pattern of SAYS_SIZE) {
    const tokens = Number(pattern.exec(message)?.[1]?.replace(/,/g, ""));
    if (Number.isFinite(tokens) && tokens > 0) return tokens;
  }
  return undefined;
}
