// HTTP header names are case-insensitive, and fetch joins two spellings of one
// name into "a, b". A header the agent writes in other capitals than the one
// the request starts with (a built-in's declared header, the browser user
// agent) has to replace it, as the same spelling does. Drives the real tool
// against a scripted undici fetch, reading the headers through undici's own
// Headers so a joined value shows as it would leave.

import { beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ calls: [] as Array<{ get(name: string): string | null }> }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (_url: unknown, opts?: { headers?: Record<string, string> }) => {
      sent.calls.push(new actual.Headers(opts?.headers));
      return new actual.Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    },
  };
});

const { createHttpRequestTool } = await import("./http-request.js");
const { BUILTIN_INTEGRATIONS } = await import("../integrations/builtins/index.js");
const { declaredHeadersFor } = await import("../integrations/declared-headers.js");
const { credentialHeader } = await import("../integrations/auth.js");
import type { SecretsStore } from "../secrets.js";

/** The headers that left on the one request the call made. */
async function sentHeaders(url: string, headers: Record<string, string>, secrets?: SecretsStore) {
  const res = await createHttpRequestTool(secrets).execute({ url, headers });
  expect(res.isError, res.content).toBeFalsy();
  expect(sent.calls).toHaveLength(1);
  return sent.calls[0];
}

const respell = (name: string): string[] =>
  [name.toLowerCase(), name.toUpperCase()].filter((spelling) => spelling !== name);

const reachable = BUILTIN_INTEGRATIONS.filter((i) => i.baseUrl && !i.baseUrl.includes("{"));
const declared = reachable.flatMap((i) =>
  Object.entries(declaredHeadersFor(`${i.baseUrl}/x`)).map(([name, value]) => ({ id: i.id, url: `${i.baseUrl}/x`, name, value })));
const credentials = reachable.flatMap((i) => {
  const carried = credentialHeader({ ...i, secretName: i.credentials[0]?.name ?? "" });
  return carried ? [{ id: i.id, url: `${i.baseUrl}/x`, name: carried.header }] : [];
});

beforeEach(() => { sent.calls.length = 0; });

describe("http_request: a header the agent sets replaces the starting one, whatever its capitals", () => {
  it("some built-in declares a header, so the cases below are not empty", () => {
    expect(declared.map((d) => d.name)).toEqual(expect.arrayContaining(["Notion-Version", "Accept", "X-EBAY-C-MARKETPLACE-ID"]));
  });

  it.each(declared.flatMap((d) => [d.name, ...respell(d.name)].map((spelling) => ({ ...d, spelling }))))(
    "$id: $spelling is the only $name sent", async ({ url, name, spelling }) => {
      expect((await sentHeaders(url, { [spelling]: "agent-value" })).get(name)).toBe("agent-value");
    });

  it.each(credentials.flatMap((c) => respell(c.name).map((spelling) => ({ ...c, spelling }))))(
    "$id: the credential header written $spelling is sent once", async ({ url, name, spelling }) => {
      expect((await sentHeaders(url, { [spelling]: "agent-value" })).get(name)).toBe("agent-value");
    });

  it.each(declared)("$id: $name is sent as declared when the agent sets another header", async ({ url, name, value }) => {
    const headers = await sentHeaders(url, { "x-request-id": "r-1" });
    expect(headers.get(name)).toBe(value);
    expect(headers.get("X-Request-Id")).toBe("r-1");
  });

  it("a host no built-in owns: the agent's user-agent replaces the browser one", async () => {
    expect((await sentHeaders("https://api.example.com/x", { "user-agent": "mine" })).get("User-Agent")).toBe("mine");
  });

  it("two spellings the agent wrote itself are both sent, neither with the declared value", async () => {
    const headers = await sentHeaders("https://api.notion.com/v1/x", { "Notion-Version": "one", "notion-version": "two" });
    expect(headers.get("Notion-Version")).toBe("one, two");
  });
});

// The JSON default for a body: undici's Headers joins a second spelling of the
// name, so "is the only one" fails if the default is added beside the agent's.
describe("http_request: the default Content-Type is added only when the agent set none", () => {
  const url = "https://api.example.com/x";
  const contentTypeSent = async (args: Record<string, unknown>) => {
    const res = await createHttpRequestTool().execute({ url, ...args });
    expect(res.isError, res.content).toBeFalsy();
    expect(sent.calls).toHaveLength(1);
    return sent.calls[0].get("content-type");
  };

  it.each(["Content-Type", "content-type", "Content-type", "content-Type", "CONTENT-TYPE"])(
    "%s written by the agent is the only one sent", async (spelling) => {
      expect(await contentTypeSent({ method: "POST", body: "hi", headers: { [spelling]: "text/plain" } })).toBe("text/plain");
    });

  it("a body with no content type from the agent is sent as application/json", async () => {
    expect(await contentTypeSent({ method: "POST", body: "{}", headers: { "x-request-id": "r-1" } })).toBe("application/json");
  });

  it.each(["POST", "GET"])("a %s with no body is sent with no content type", async (method) => {
    expect(await contentTypeSent({ method })).toBeNull();
  });
});
