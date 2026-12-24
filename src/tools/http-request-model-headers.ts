/**
 * The headers http_request sends: the ones the request starts with
 * (http-request-transport.ts startingHeaders), then the model's own. Header
 * names are case-insensitive, and fetch joins two spellings of one name into
 * "a, b", so a model header replaces the starting one of that name however
 * either is capitalized.
 */
export function withModelHeaders(starting: Record<string, string>, model: ReadonlyArray<readonly [string, string]>): Record<string, string> {
  const replaced = new Set(model.map(([name]) => name.toLowerCase()));
  const kept = Object.entries(starting).filter(([name]) => !replaced.has(name.toLowerCase()));
  return Object.fromEntries([...kept, ...model]);
}
