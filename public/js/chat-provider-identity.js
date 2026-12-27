// ── Chat: which provider is selected, is it connected, what is it called ──
//
// Split out of chat-status-bar.js along a real seam: everything here answers
// "identity of the current provider" and is consumed by the model chip, the
// cascade menu and the providers-payload freshness check alike.
//
// Loaded BEFORE chat-status-bar.js in app.html. Order is not tight — these are
// only ever called from inside functions, long after every script has parsed —
// but keeping them adjacent makes the dependency obvious.
//
// External deps (classic-script globals): apiFetch (shared-api.js).

// Resolve the picker entry for the SELECTED provider — by id, never by
// position. The server sets `active: current.provider === id` and only lists a
// provider whose credential gate passed, so a selection with no credential is
// absent from the list entirely and NOTHING is active. The old
// `find(p => p.active) || providers[0]` fallback then grabbed whatever provider
// happened to sit first and rendered its name beside the selected provider's
// model — "OpenAI Codex ▸ grok-4.5", a pairing that exists nowhere. It read as
// a confident answer and hid the real fault: the selected provider has no
// credential, so every turn against it fails.
//
// Returns null when the selection isn't connected. Callers must say so; there
// is no neighbouring provider that would be a correct substitute.
function laxResolveActiveProvider(data) {
  const providers = data && data.providers;
  if (!Array.isArray(providers)) return null;
  const id = data && data.current && data.current.provider;
  if (!id) return null;
  return providers.find(p => p.id === id) || null;
}

// A providers payload is "complete" once there is nothing further to wait for.
// On a cold boot /api/providers returns instantly but with the Ollama model
// cache still warming server-side, so the selected provider's models come back
// empty — the source of the empty picker boxes. Static-model providers (xAI,
// Anthropic, etc.) are complete on the first hit since their models come from
// the registry, not the warming cache.
function isProvidersComplete(data) {
  if (!data || !Array.isArray(data.providers) || data.providers.length === 0) return false;
  if (!data.current || !data.current.provider) return false;
  // The server has not judged every local runtime yet (its first sweep is
  // pending, or a blocked boot starved the probes): a missing "Local Models"
  // entry is not an answer, whichever provider is selected.
  if (data.localSettling) return false;
  const active = laxResolveActiveProvider(data);
  // Selected provider isn't in the list at all — its credential gate failed
  // server-side. No amount of refetching changes that, so the payload IS
  // settled: report complete and let the chip render the disconnected state
  // rather than spin through ensureProvidersLoaded's ten retries every boot.
  if (!active) return true;
  return Array.isArray(active.models) && active.models.length > 0;
}

// Static provider labels — the registry feed is the ONLY one with no credential
// gating, so it's the only thing that can still name a provider the picker has
// dropped. The fetch + cache belong to provider-registry.js (the renderer's one
// reader); this just holds the derived id→label map so the SYNCHRONOUS chip
// render in updateStatusBar can look a name up without awaiting.
let _providerLabels = null;
async function loadProviderLabels() {
  _providerLabels = laxProviderLabels(await laxProviderRegistry());
  return _providerLabels;
}

// Falls back to the raw id rather than inventing a name: an unlabelled "xai"
// is honest, "OpenAI Codex" was not.
function laxProviderLabel(id) {
  if (!id) return '—';
  return (_providerLabels && _providerLabels[id]) || id;
}

// Why turns on the selected provider will fail, for the chip's tooltip. A stored
// choice naming a provider this app does not have (one it stopped supporting)
// has nothing to connect, only another to pick. An empty label map is a
// registry that did not load, which proves nothing.
function laxDisconnectedReason(id) {
  const known = _providerLabels || {};
  if (id && Object.keys(known).length > 0 && !(id in known)) {
    return `${id} is not available in Local Agent X, so turns against it will fail. Click to pick another provider.`;
  }
  return `${laxProviderLabel(id)} is selected but has no credential on this machine, so it is not in the picker and turns against it will fail. Click to connect it or switch provider.`;
}
