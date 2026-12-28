import { describe, expect, it } from "vitest";
import { graphqlMayRun, readsOnly } from "./graphql-operation.js";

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

describe("graphqlMayRun", () => {
  const may = (body: unknown) => graphqlMayRun(body, ["payUp", "sendBack"]);
  it("a request that only queries, or changes something else, runs none of them", () => {
    expect(may('{"query":"{ a }"}')).toBe(false);
    expect(may({ query: '{ orders(query: "payUp") { id } }' })).toBe(false);
    expect(may({ query: "mutation { rename { id } payUpLater { id } }", variables: { to: "x" } })).toBe(false);
  });
  it.each([
    ["by name", { query: "mutation { payUp { id } }" }],
    ["behind an alias", { query: "mutation { rename: payUp { id } }" }],
    ["behind a query", { query: "query A { a } mutation B { sendBack { id } }", operationName: "B" }],
    ["in a fragment", { query: "mutation { ...F } fragment F on Mutation { payUp { id } }" }],
    ["one of a list", [{ query: "{ a }" }, { query: "mutation { payUp { id } }" }]],
    ["in a string run in bulk", { query: 'mutation { runInBulk(mutation: "mutation {\\npayUp { id } }") { id } }' }],
    ["in a variable run in bulk", { query: "mutation M($m: String!) { runInBulk(mutation: $m) { id } }", variables: { m: "mutation { payUp { id } }" } }],
    ["spelled with an escape", { query: 'mutation { runInBulk(mutation: "mutation { \\u0070ayUp { id } }") { id } }' }],
  ])("%s", (_how, body) => {
    expect(may(body)).toBe(true);
    expect(may(JSON.stringify(body))).toBe(true);
  });
  it("a body that can't be read may run any", () => {
    for (const body of [undefined, "", "{ a }", "[]", "null", '{"id":"persisted"}', '{"query":1}']) expect(may(body), String(body)).toBe(true);
  });
});
