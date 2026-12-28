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

/** The same for a request body: `{"query": "…"}`, or a list of them. */
export function graphqlBodyReadsOnly(body: unknown): boolean {
  let sent: unknown = body;
  if (typeof body === "string") { try { sent = JSON.parse(body); } catch { return false; } }
  const all = Array.isArray(sent) ? sent : [sent];
  return all.length > 0 && all.every((one) => {
    const document = (one as { query?: unknown } | null)?.query;
    return typeof document === "string" && readsOnly(document);
  });
}
