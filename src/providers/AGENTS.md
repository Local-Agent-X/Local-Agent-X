# providers

**Owns:** Per-provider metadata and wire plumbing — the `PROVIDERS` registry, provider ids, model catalog and capability stores, the HTTP / Ollama / Codex wire adapters, and per-provider history cleanup before a request is sent.
**Does not own:** Per-turn transport adapters (how a turn streams and finalizes) → `src/canonical-loop/adapters/`; credentials and sign-in → `src/auth/`; the whole per-turn request pipeline → `src/agent-request/`.
**Entry:** no index. Public files: `registry.ts` (`PROVIDERS`), `provider-ids.ts` (`PROVIDER_IDS`, `ProviderId`), `sanitize.ts` (history cleanup), `adapters/` behind `adapter/base-adapter.ts`, `model-catalog.ts`, `resolve-provider-context.ts`, `waiting-work.ts` (the one notice that work waits for a provider, and what is owed), `model-provider-keys.ts` (which requested secrets are keys for a model provider, and what the secret prompt and the agent are told about one).

## Invariants
- Adding a provider = one `PROVIDER_IDS` entry + one `PROVIDERS` entry; every other site reads `PROVIDERS`. Never add an `if (provider === ...)` branch at a call site — the `transport` discriminant encodes the Anthropic Messages vs OpenAI-compat split.
- `anthropic` (subscription sign-in) and `anthropic-api` (saved key) are distinct ids sharing one runtime; what the user picked is what runs, is billed and is sized.
- `sanitize.ts` is the only place chat history is truncated and digested per channel; its keep counts and clip boundaries are golden-pinned.
- Adapters speak the wire format only; routing, failover and credential choice happen above them.
- Which search a turn uses is `provider-web-search.ts`: the provider's own search where the lane has one (each lane adds its tool where it builds the request), LAX's `web_search` elsewhere and in strict web access. A new provider is placed in `provider-web-search.test.ts`.
- A search the provider ran is no tool call, so the model only knows of it because it is told: `provider-search-history.ts` keeps it on the assistant row and words it, `src/canonical-loop/turn-loop/search-record-rows.ts` states it in every request. Code that copies, merges or summarizes an assistant row carries `_webSearches` along.

## Coupled to
| If you change | Also check | Guard |
|---|---|---|
| `provider-ids.ts` / `registry.ts` | `src/agent-request/resolve-provider.ts`, `src/auth/resolve.ts`, `src/routes/settings/providers.ts`, `src/canonical-loop/runtime-failover.ts` | `chat-models.test.ts`, `model-catalog.test.ts`, `resolve-provider-context.test.ts` |
| `adapters/openai-http.ts`, `adapters/ollama-native.ts` | `src/canonical-loop/adapters/openai-compat/chat-transport.ts` | `adapters/openai-http.test.ts`, `adapters/ollama-native.test.ts` |
| `sanitize.ts` | `src/agent-request/prepare-request.ts`, `src/context-manager/compaction-policy.ts` | `sanitize.golden.test.ts` |
| `adapters/openai-param-support.ts` | `adapters/openai-param-rejections.ts` | `adapters/openai-param-support.test.ts` |

## Tests
`npx vitest run src/providers` (PowerShell on Windows)
