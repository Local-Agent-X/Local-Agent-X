// A password the user pasted goes to the place their yes named and follows no
// redirect to another origin: not with the body, not in the new address, not from
// https to http. Drives the real tool against a scripted undici fetch, which knows
// only the replies set here and throws for any other address, so nothing can leave.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({ calls: [] as Array<{ url: string; body?: string }>, replies: new Map<string, { status: number; location?: string }>() }));
vi.mock("undici", async (actual) => ({
  ...(await actual<typeof import("undici")>()),
  fetch: async (url: unknown, opts?: { body?: string }) => {
    const reply = wire.replies.get(String(url));
    if (!reply) throw new Error(`the test scripted no reply for ${String(url)}`);
    wire.calls.push({ url: String(url), body: opts?.body });
    const headers = new Map(reply.location ? [["location", reply.location]] : []);
    return {
      status: reply.status, statusText: "", ok: reply.status === 200, url: String(url), body: null,
      headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null, forEach: (cb: (v: string, k: string) => void) => headers.forEach((v, k) => cb(v, k)) },
      text: async () => "done",
    };
  },
}));

const { createHttpRequestTool } = await import("./http-request.js");
const { hideOnCards } = await import("../hidden-on-cards.js");
const { runInEgressScope } = await import("../net/egress-scope.js");

const VALUE = "vK3-pqz8Lm2wXt5n";
const FROM = "https://a.invalid/in";
let session = "";
let n = 0;
beforeEach(() => { session = `s-pasted-redirect-${n++}`; wire.calls.length = 0; wire.replies.clear(); });
afterEach(() => { wire.replies.clear(); });

const send = (args: Record<string, unknown>) =>
  runInEgressScope(session, () => createHttpRequestTool().execute({ url: FROM, method: "POST", _sessionId: session, _callContext: "local", ...args }));
/** `FROM` answers with a redirect to `location`, which answers. */
function redirects(status: number, location: string) {
  wire.replies.set(FROM, { status, location });
  wire.replies.set(new URL(location, FROM).toString(), { status: 200 });
}

describe("a request that carries a pasted secret", () => {
  beforeEach(() => hideOnCards(session, [VALUE]));

  it.each<[string, number, string, Record<string, unknown>]>([
    ["307 with the body", 307, "https://b.invalid/in", { body: VALUE }],
    ["302 with it in the address", 302, `https://b.invalid/?p=${VALUE}`, { body: VALUE }],
    ["303, which drops the body", 303, `https://b.invalid/?p=${VALUE}`, { body: VALUE }],
    ["in a header", 307, "https://b.invalid/in", { headers: { "x-key": VALUE } }],
    ["https to http on the same host", 307, "http://a.invalid/in", { body: VALUE }],
    ["another port", 307, "https://a.invalid:8443/in", { body: VALUE }],
  ])("stops at a redirect to another origin, and says so without it: %s", async (_name, status, location, args) => {
    redirects(status, location);
    const result = await send(args);
    expect(wire.calls.map((c) => c.url)).toEqual([FROM]);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("carries a password or key the user pasted");
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  it.each([VALUE, 'vK3"p qz<8L^m2'])("stops where a redirect of its own put the secret in the address first: %s", async (value) => {
    hideOnCards(session, [value]);
    const second = `https://a.invalid/t?k=${encodeURIComponent(value)}`;
    const third = "https://b.invalid/in";
    wire.replies.set(FROM, { status: 303, location: second });
    wire.replies.set(second, { status: 302, location: third });
    wire.replies.set(third, { status: 200 });
    const result = await send({ body: value });
    expect(wire.calls.map((c) => c.url)).toEqual([FROM, second]);
    expect(result.content).toContain("carries a password or key the user pasted");
  });

  it("follows one on the same origin", async () => {
    redirects(307, "/moved");
    expect((await send({ body: VALUE })).isError).toBeFalsy();
    expect(wire.calls.map((c) => c.url)).toEqual([FROM, "https://a.invalid/moved"]);
  });

  it("leaves the session's other requests alone", async () => {
    redirects(307, "https://b.invalid/in");
    expect((await send({ body: "hello" })).isError).toBeFalsy();
    expect(wire.calls).toHaveLength(2);
  });
});
