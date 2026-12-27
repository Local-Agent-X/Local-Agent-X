// Which requests are the paired phone's. A route holds the phone to its limits by
// this mark (agents/phone-changes.ts), so the bridge puts it on every request, and
// nothing the phone sends can take it off, change it or say someone else is asking.
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ControlTransport } from "../screen-stream/peer.js";
import { HttpTunnelBridge } from "./http-tunnel-bridge.js";
import { cameThroughPhoneTunnel } from "./phone-tunnel-marker.js";

let seen: IncomingHttpHeaders = {};
const server = createServer((req, res) => {
  seen = req.headers;
  res.setHeader("content-type", "application/json");
  res.end("{}");
});
let origin = "";
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

/** What the loopback server is sent, over real fetch and http, for a request with these headers. */
async function received(headers?: Record<string, string>): Promise<IncomingHttpHeaders> {
  seen = {};
  const bridge = new HttpTunnelBridge({ loopback: () => ({ origin, token: "op-tok" }) });
  let deliver: (text: string) => void = () => {};
  const answered = new Promise<{ status: number }>((done) => {
    const transport: ControlTransport = { send: (text) => done(JSON.parse(text)), onMessage: (handler) => { deliver = handler; }, onClose: () => {} };
    bridge.attach(transport);
  });
  deliver(JSON.stringify({ t: "req", id: "1", method: "PATCH", path: "/api/personal-agents/tpl-1", body: "{}", ...(headers ? { headers } : {}) }));
  expect((await answered).status).toBe(200);
  return seen;
}

describe("a request through the phone's tunnel", () => {
  it("is always marked, whatever the phone sends under that name", async () => {
    const sent: Array<Record<string, string> | undefined> = [undefined, {}, { "x-lax-tunnel": "0" }, { "X-Lax-Tunnel": "" }];
    for (const headers of sent) {
      const got = await received(headers);
      expect(got["x-lax-tunnel"], JSON.stringify(headers)).toBe("1");
      expect(cameThroughPhoneTunnel({ headers: got })).toBe(true);
    }
  });

  it("never carries the phone's own word on who is asking", async () => {
    const got = await received({ "x-lax-door": "1", "X-LAX-Anything": "1", authorization: "Bearer other", AUTHORIZATION: "Bearer third" });
    expect(got.authorization).toBe("Bearer op-tok");
    expect(Object.keys(got).filter((name) => name.startsWith("x-lax-"))).toEqual(["x-lax-tunnel"]);
  });

  it("keeps the headers a request needs", async () => {
    expect(await received({ "content-type": "application/json", accept: "application/json", range: "bytes=0-" }))
      .toMatchObject({ "content-type": "application/json", accept: "application/json", range: "bytes=0-" });
  });
});

it("the mark is read by presence, never by value", () => {
  for (const value of ["1", "0", "", "0, 1"]) expect(cameThroughPhoneTunnel({ headers: { "x-lax-tunnel": value } }), value).toBe(true);
  expect(cameThroughPhoneTunnel({ headers: { "x-lax-door": "1" } })).toBe(false);
});
