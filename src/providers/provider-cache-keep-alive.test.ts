// Every provider says what keeps its prompt cache from expiring while a person
// is away from a chat.
//
// It was built for Claude first (anthropic-client/cache-keep-alive.ts), and the
// owner's rule is that a change in the model path lands for every provider
// (AGENTS.md). A keep-alive is only honest where the provider publishes a cache
// lifetime that a request renews and a way to renew it without a reply; where
// it does not, sending requests on a guessed timer spends the user's money on
// nothing. So each provider is listed with what it gets and why, and a new one
// fails this test until it is added.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROVIDER_IDS, type ProviderId } from "./provider-ids.js";

type KeepAlive = { how: "replay" } | { how: "none"; why: string };

const KEEP_ALIVE: Record<ProviderId, KeepAlive> = {
  // A read renews an entry for its full TTL at no extra cost, and a request
  // with max_tokens 0 reads the prefix without a reply: the chat's last
  // request is sent so before the entry expires (cache-keep-alive.ts).
  anthropic: { how: "replay" },
  "anthropic-api": { how: "replay" },
  codex: { how: "none", why: "The Codex CLI holds the conversation and sends its own requests; there is no request on this side to send again." },
  openai: { how: "none", why: "The cache is automatic and kept for a time that depends on load (minutes, up to an hour), not a lifetime a request renews; a keep-alive would also have to generate at least one token." },
  xai: { how: "none", why: "Grok caches automatically and publishes no cache lifetime that a request renews, so there is no time to send one ahead of." },
  gemini: { how: "none", why: "Gemini's implicit cache publishes no lifetime that a request renews; its explicit caches are a separate, billed store, not a keep-alive." },
  local: { how: "none", why: "A local server keeps the prompt's state as long as the model stays loaded, which the residency hold already does (local-runtimes/residency.ts); nothing expires to renew." },
  "ollama-cloud": { how: "none", why: "Hosted Ollama publishes no prompt cache lifetime that a request renews." },
  cerebras: { how: "none", why: "Cerebras publishes no prompt cache lifetime that a request renews." },
  custom: { how: "none", why: "An endpoint the user adds can be anything; nothing is known about its cache to renew." },
};

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("prompt cache keep-alive, every provider", () => {
  it("lists every provider, and no other", () => {
    expect(Object.keys(KEEP_ALIVE).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it("gives every provider without a keep-alive its reason", () => {
    for (const [id, k] of Object.entries(KEEP_ALIVE)) {
      if (k.how === "none") expect(k.why.length, id).toBeGreaterThan(40);
    }
  });

  it("turns the keep-alive on for a person's chat on the providers that have one", () => {
    // Both Anthropic entries run the one adapter the chat runner registers.
    const runner = readFileSync(join(SRC, "canonical-loop/chat-runner/register-adapter.ts"), "utf-8");
    expect(runner).toContain("keepCacheWarm: true");
    const transport = readFileSync(join(SRC, "canonical-loop/adapters/anthropic-transport.ts"), "utf-8");
    expect(transport).toContain("keepCacheWarm: req.keepCacheWarm");
  });
});
