import { describe, expect, it } from "vitest";
import { graphqlBodyReadsOnly, readsOnly } from "./graphql-operation.js";

describe("readsOnly", () => {
  it.each([
    "{ shop { name } }",
    "query Q($n: Int = 3) @a(b: {c: 1}) { orders(first: $n) { id } }",
    "query A { a } query B { b } fragment F on Order { id }",
    "# mutation { x }\n{ a }",
    'query { search(q: "} mutation { x }") { id } }',
    'query { search(q: """ " } mutation """) { id } }',
    "query { mutation { id } }",
  ])("%s reads", (doc) => { expect(readsOnly(doc)).toBe(true); });

  it.each([
    "mutation { refundCreate { id } }",
    "{ a } mutation B { b }",
    "fragment F on Order { id } mutation { x }",
    "subscription { x }",
    "# only a comment\nmutation M { x }",
    'query { a(q: "\\"") { id } } mutation { x }',
    "", "query", "{ a", "{ a }}", 'query { a(q: "open) }', "(a) { b }", "fragment F on Order { id }",
  ])("%s does not", (doc) => { expect(readsOnly(doc)).toBe(false); });
});

describe("graphqlBodyReadsOnly", () => {
  it("reads the document out of a request, or every one of a list", () => {
    expect(graphqlBodyReadsOnly('{"query":"{ a }"}')).toBe(true);
    expect(graphqlBodyReadsOnly({ query: "{ a }" })).toBe(true);
    expect(graphqlBodyReadsOnly('[{"query":"{ a }"},{"query":"mutation { b }"}]')).toBe(false);
    for (const body of [undefined, "", "{ a }", "[]", "null", '{"id":"persisted"}', '{"query":1}']) expect(graphqlBodyReadsOnly(body), String(body)).toBe(false);
  });
});
