// The run rules let a call that only reads go out of a session holding outside
// content. That is safe only while a method judged as reading cannot carry a
// body, and one nobody listed (read as a GET) is never sent.
import { beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ methods: [] as string[] }));
vi.mock("./web-egress.js", async (importActual) => ({
  ...(await importActual<typeof import("./web-egress.js")>()),
  canonicalFetch: async (_url: string, init: { method: string }) => { sent.methods.push(init.method); return new Response("ok"); },
}));

const { createHttpRequestTool } = await import("./http-request.js");
const { READ_METHODS } = await import("./http-egress-guard.js");
const { ioActionOf } = await import("../tool-registry.js");
const { IO_ACTIONS } = await import("../tool-execution/run-rules.js");

const SENT = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
const NOT_SENT = ["TRACE", "CONNECT", "PROPFIND", "MKCOL", "MOVE", "PURGE", "QUERY", "POST ", "GET\r\nX: y"];
const call = (args: Record<string, unknown>) => createHttpRequestTool().execute({ url: "https://example.com/x", ...args });

beforeEach(() => { sent.methods.length = 0; });

describe("http_request methods", () => {
  it("the methods refused a body are the ones the run rules judge as reading", () => {
    expect([...READ_METHODS].map((m) => m.toLowerCase()).sort()).toEqual([...IO_ACTIONS.http.reads].sort());
  });

  it("a method that goes out with a body is judged as a write, in any casing", async () => {
    for (const method of SENT.flatMap((m) => [m, m.toLowerCase(), m[0] + m.slice(1).toLowerCase()])) {
      sent.methods.length = 0;
      const r = await call({ method, body: "note" });
      const judgedAsWrite = IO_ACTIONS.http.changes.includes(ioActionOf("http_request", { method }));
      expect(sent.methods, method).toEqual(judgedAsWrite ? [method.toUpperCase()] : []);
      if (!judgedAsWrite) expect(r.content, method).toContain("must not have a body");
    }
  });

  it("no method given is a GET, so it may not carry a body either", async () => {
    expect((await call({ body: { a: 1 } })).isError).toBe(true);
    expect(sent.methods).toEqual([]);
  });

  it("every listed method goes out without a body", async () => {
    for (const method of SENT) await call({ method });
    expect(sent.methods).toEqual(SENT);
  });

  it("a method nobody listed is refused before anything is sent", async () => {
    for (const method of NOT_SENT) {
      const r = await call({ method });
      expect(r.content, method).toContain("Invalid HTTP method");
    }
    expect(sent.methods).toEqual([]);
  });
});
