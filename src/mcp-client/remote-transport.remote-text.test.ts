// A call a remote MCP server's certificate stops marks the chat as having read
// outside content when the failure gives names from that certificate, and no
// other failure to reach the server does. The real transport and session run
// over a stand-in network; the certificate errors are Node's own.
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkServerIdentity, type PeerCertificate } from "node:tls";

const net = vi.hoisted(() => ({ answer: null as null | ((request: { method?: string; id?: unknown }) => { status?: number; result?: unknown }) }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (_url: string, init: { method?: string; body?: string }) => {
      if (init.method !== "POST") return new actual.Response(null, { status: 405 });
      const request = JSON.parse(init.body!) as { method?: string; id?: unknown };
      const { status = 200, result } = net.answer!(request);
      const body = result === undefined ? null : JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      return new actual.Response(body, { status, headers: { "content-type": "application/json", "mcp-session-id": "s-1" } });
    },
  };
});

const { MCPHttpTransport } = await import("./http-transport.js");
const { MCPRpcSession } = await import("./rpc-session.js");
const { PROTOCOL_VERSION } = await import("./types.js");
const { applyResultTaintPolicy, setPreExecuteTaintFloor } = await import("../tool-execution/sensitive-read-taint.js");
const { clearExternalIngestion, hasExternalIngestion } = await import("../data-lineage/external.js");

const TOOL = "mcp_docs_echo";
const SESSION = `mcp-certificate-${process.pid}`;
const open: Array<{ close(): void }> = [];
afterEach(() => {
  clearExternalIngestion(SESSION);
  for (const transport of open.splice(0)) transport.close();
});

const unreachable = (cause: Error) => (): never => { throw new TypeError("fetch failed", { cause }); };
const wrongCertificate = (cert: { subjectaltname?: string; subject?: { CN?: string } }) =>
  unreachable(checkServerIdentity("docs.example", { subject: {}, ...cert } as PeerCertificate)!);

/** One call on a new session, answered by `net.answer` as `prepare` leaves it, and whether its result marked the chat. */
async function call(prepare: (session: InstanceType<typeof MCPRpcSession>) => Promise<void> = async () => {}) {
  const transport = new MCPHttpTransport({ serverName: "docs", url: "https://docs.example/mcp" });
  open.push(transport);
  const session = new MCPRpcSession(transport, "docs");
  await transport.start();
  await prepare(session);
  const result = await session.callTool("echo", {});
  applyResultTaintPolicy(TOOL, {}, SESSION, result, setPreExecuteTaintFloor(TOOL, {}, SESSION));
  expect(result.isError).toBe(true);
  return { text: result.content, marked: hasExternalIngestion(SESSION) };
}

describe("an MCP call that cannot reach its server", () => {
  it.each([
    ["other names", { subjectaltname: "DNS:green.umbrella" }],
    ["another common name", { subject: { CN: "green.umbrella" } }],
  ])("marks the chat when the certificate gives %s", async (_what, cert) => {
    net.answer = wrongCertificate(cert);
    const { text, marked } = await call();
    expect(text).toMatch(/^MCP tool error: MCP server docs could not be reached: .*green\.umbrella/);
    expect(marked).toBe(true);
  });

  it("marks it when the certificate is met while the session is started again", async () => {
    const { text, marked } = await call(async (session) => {
      net.answer = (request) => ({ result: request.method === "initialize" ? { protocolVersion: PROTOCOL_VERSION } : { tools: [] } });
      await session.initialize();
      net.answer = (request) => (request.method === "initialize" ? wrongCertificate({ subjectaltname: "DNS:green.umbrella" })() : { status: 404 });
    });
    expect(text).toMatch(/would not start a new one: .*green\.umbrella/);
    expect(marked).toBe(true);
  });

  it.each([
    ["the certificate gives no names", wrongCertificate({})],
    ["the connection was refused", unreachable(Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:443"), { code: "ECONNREFUSED" }))],
    ["it timed out", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }],
  ])("does not when %s", async (_why, answer) => {
    net.answer = answer;
    const { text, marked } = await call();
    expect(text).toContain("could not be reached");
    expect(marked).toBe(false);
  });
});
