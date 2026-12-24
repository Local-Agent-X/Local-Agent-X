// eBay's Inventory API refuses a write without Content-Language, and refuses
// the `accept-language: *` undici's fetch adds to a request that names none.
// Every declared endpoint is called through the agent's http_request and the
// real undici fetch, and judged by the headers a local server received: only
// the address dialed is changed, from api.ebay.com to that server.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const fakeEbay = vi.hoisted(() => ({ origin: "" }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: (url: string, init?: Parameters<typeof actual.fetch>[1]) => {
      const { origin, pathname, search } = new URL(url);
      if (origin !== "https://api.ebay.com") throw new Error(`unexpected request to ${origin}`);
      return actual.fetch(`${fakeEbay.origin}${pathname}${search}`, init);
    },
  };
});

const { createHttpRequestTool } = await import("../../tools/http-request.js");
const { ebayIntegration } = await import("./ebay.js");

const received: Array<{ method: string; path: string; headers: IncomingHttpHeaders }> = [];

/** What the fake eBay refuses the request for, or null when it takes it. */
function refusal(method: string, path: string, headers: IncomingHttpHeaders): string | null {
  if (!path.startsWith("/sell/inventory/")) return null;
  if (!headers["accept-language"] || headers["accept-language"] === "*") return "Invalid value for header Accept-Language.";
  if (["PUT", "POST"].includes(method) && !headers["content-language"]) return "Invalid value for header Content-Language.";
  return null;
}

let server: Server;
beforeAll(async () => {
  server = createServer((req, res) => {
    const method = req.method!;
    const path = req.url!;
    received.push({ method, path, headers: req.headers });
    req.resume().on("end", () => {
      const message = refusal(method, path, req.headers);
      res.writeHead(message ? 400 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(message ? { errors: [{ errorId: 25709, domain: "API_INVENTORY", message }] } : {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fakeEbay.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => { received.length = 0; });

describe("eBay's declared endpoints, as eBay receives them", () => {
  it.each(ebayIntegration.endpoints.map((e) => [e.name, e] as const))("%s names its languages and is accepted", async (_name, endpoint) => {
    const path = endpoint.path.replace(/\{\w+\}/g, "test-1");
    const res = await createHttpRequestTool().execute({
      url: `${ebayIntegration.baseUrl}${path}`,
      method: endpoint.method,
      ...(endpoint.method === "GET" ? {} : { body: "{}" }),
    });

    expect(res.content).toContain("HTTP 200");
    expect(res.isError).toBeFalsy();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: endpoint.method,
      path,
      headers: { "accept-language": "en-US", "content-language": "en-US", "x-ebay-c-marketplace-id": "EBAY_US" },
    });
  });
});
