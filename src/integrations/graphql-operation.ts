/**
 * Whether a GraphQL request only reads. GraphQL sends every call as a POST, so
 * the method says nothing; the document does. Its operations are named at the
 * top level, outside every brace, and one that is not a query changes
 * something. Anything this can't read is not taken for a read.
 */

/** Words and brackets, past comments and both kinds of string. */
const TOKEN = /#[^\n\r]*|"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n\r])*"|[_A-Za-z][_0-9A-Za-z]*|[{}()]|"/g;

export function readsOnly(document: string): boolean {
  let depth = 0;
  let operations = 0;
  // At the top level a definition starts with its own keyword, or with the
  // brace of a query that leaves the keyword out.
  let started = false;
  for (const [token] of document.matchAll(TOKEN)) {
    if (token === '"') return false;
    if (token.startsWith("#") || token.startsWith('"')) continue;
    if (token === "{" || token === "(") {
      if (depth === 0 && !started) { if (token === "(") return false; operations++; started = true; }
      depth++;
    } else if (token === "}" || token === ")") {
      if (--depth < 0) return false;
      if (depth === 0 && token === "}") started = false;
    } else if (depth === 0 && !started) {
      if (token === "query") operations++;
      else if (token !== "fragment") return false;
      started = true;
    }
  }
  return depth === 0 && !started && operations > 0;
}

/** A document sent in the address (`?query=…`), as a body would hold it; null
 *  when there is none. */
export function documentInAddress(address: URL): Record<string, string> | null {
  return address.searchParams.has("query") ? Object.fromEntries(address.searchParams) : null;
}

/** Every text in a value, keys aside. */
function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];
}

/**
 * Whether a request body (`{"query": "…"}`, or a list of them) may run one of
 * these mutations. A document that only queries runs none; in any other, the
 * name anywhere in the request counts, since a mutation can be named in a
 * fragment, behind an alias, or in a string another one runs in bulk. A body
 * that can't be read may run any.
 */
export function graphqlMayRun(body: unknown, mutations: readonly string[]): boolean {
  let sent: unknown = body;
  if (typeof body === "string") { try { sent = JSON.parse(body); } catch { return true; } }
  const all = Array.isArray(sent) ? sent : [sent];
  const named = new RegExp(`\\b(?:${mutations.join("|")})\\b`);
  return all.length === 0 || all.some((one) => {
    const document = (one as { query?: unknown } | null)?.query;
    if (typeof document !== "string") return true;
    if (readsOnly(document)) return false;
    return textsIn(one).some((text) => named.test(text.replace(/\\u([0-9a-f]{4})/gi, (_m, code: string) => String.fromCharCode(parseInt(code, 16))).replace(/\\+[a-z]/g, " ")));
  });
}
