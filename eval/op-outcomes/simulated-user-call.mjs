// One model call for the simulated user (simulated-user.mjs askModelInChild),
// in its own process on the data dir prepared for it. Runs the built client in
// dist/, as the isolated servers do; run.mjs refuses a dist older than src/.
//
// stdin:  {"provider","model","system","user"}
// stdout: `REPLY "<the model's text>"`, or `REPLY null` when there was none
//         (the reason is in the log lines beside it).
import { resolveCredential } from "../../dist/auth/resolve.js";
import { classifyWithLLM } from "../../dist/classifiers/classify-with-llm.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const { provider, model, system, user } = JSON.parse(input);

const apiKey = provider === "local" ? "ollama" : ((await resolveCredential(provider).catch(() => null))?.credential ?? "");
const reply = await classifyWithLLM({
  category: "eval-simulated-user",
  systemPrompt: system,
  userPrompt: user,
  parse: (raw) => raw,
  role: "review", // the model named, never a smaller one
  timeoutMs: 120_000,
  maxResponseChars: 4_000,
  providerOverride: { provider, apiKey, model },
});
process.stdout.write(`REPLY ${JSON.stringify(reply)}\n`, () => process.exit(0));
