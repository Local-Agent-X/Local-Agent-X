// A command's output is one channel, whichever tool hands it back. The process
// tools (a dev server's stdout, a background command's line) used to be masked
// for registered values only, like a source file the model is editing, so a
// server printing `API_KEY=…` reached the model whole while the same line from
// bash was masked.
import { afterEach, describe, expect, it } from "vitest";
import { maskDeliveredSecrets } from "./sensitive-read-taint.js";
import { knownSecretValues, unregisterRedactedSecretValue } from "../security/secrets/index.js";

const used: string[] = [];
const keyLine = (n: number) => {
  const value = `${n}a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6`.slice(0, 32);
  used.push(value);
  return { value, line: `server ready\nAPI_KEY=${value}\nlistening on 5173` };
};
afterEach(() => { for (const v of used.splice(0)) unregisterRedactedSecretValue(v); });

describe("command output gets the same mask as bash, whichever tool returns it", () => {
  it("masks a credential in process output", () => {
    ["bash", "process_status", "process_list", "process_start", "process_restart"].forEach((tool, i) => {
      const { value, line } = keyLine(i + 1);
      const out = maskDeliveredSecrets(tool, {}, { content: line });
      expect(out.content, tool).not.toContain(value);
      expect(out.content, tool).toContain("listening on 5173");
    });
  });

  it("still leaves a credential-shaped string in a file the model is reading", () => {
    const { value, line } = keyLine(9);
    expect(maskDeliveredSecrets("read", { path: "fixtures/env.example" }, { content: line }).content).toContain(value);
  });
});

// A key in its vendor's exact format was masked in chat and memory only, so a
// bare one in any tool's output reached the model (2026-12-25).
describe("an exact vendor key format is masked in every result", () => {
  const RUN = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6kL8mN1pQ3rS5tU7v";
  const KEYS: Array<[string, string]> = [
    ["Groq Key", `gsk_${RUN.slice(0, 52)}`],
    ["Hugging Face Token", `hf_${"aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH"}`],
    ["Stripe Webhook Secret", `whsec_${RUN.slice(0, 32)}`],
    ["Stripe Restricted Key", `rk_live_${RUN.slice(0, 24)}`],
    ["Perplexity Key", `pplx-${RUN.slice(0, 48)}`],
  ];

  it.each(KEYS)("%s, whichever tool returned it, and it is not registered", (name, key) => {
    for (const tool of ["bash", "process_status", "read", "grep", "http_request", "web_fetch", "email_read", "memory_search", "browser", "sql_query", "document"]) {
      const out = maskDeliveredSecrets(tool, {}, { content: `line one ${key} end`, metadata: { stderr: key } } as never);
      expect(JSON.stringify(out), tool).not.toContain(key.slice(4));
      expect(out.content, tool).toMatch(new RegExp(`^line one .{4}\\*{4} end\\n\\n\\[2 secret values masked \\(${name}\\)`));
    }
    expect(knownSecretValues()).not.toContain(key);
  });

  it("leaves a public anon JWT in a file being read, and text that only starts like a key", () => {
    const jwt = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIn0.${RUN.slice(0, 43)}`;
    const maps = `AIza${RUN.slice(0, 35)}`;
    expect(maskDeliveredSecrets("bash", {}, { content: maps }).content).not.toContain(maps);
    used.push(maps);
    unregisterRedactedSecretValue(maps);
    for (const text of [`const anon = "${jwt}";`, `apiKey: "${maps}"`, `pk_live_${RUN.slice(0, 24)}`, "hf_transfer gsk_settings whsec_placeholder"]) {
      expect(maskDeliveredSecrets("read", {}, { content: text }).content).toBe(text);
    }
  });
});
