// A token answer is read through a cap: a token server can be one an
// arbitrary remote MCP server named, so an answer past 64 KB is refused
// rather than read into memory whole.
import { beforeEach, describe, expect, it, vi } from "vitest";

let answer: { status: number; body: string } = { status: 200, body: "" };
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async () => new Response(answer.body, { status: answer.status })),
}));

const { postTokenForm } = await import("./token-request.js");

beforeEach(() => { answer = { status: 200, body: JSON.stringify({ access_token: "t1", token_type: "Bearer" }) }; });

describe("postTokenForm", () => {
  it("reads an answer within the cap", async () => {
    expect(await postTokenForm("https://auth.example.com/token", { grant_type: "client_credentials" })).toMatchObject({ ok: true, accessToken: "t1" });
  });

  it("refuses an answer past 64 KB without reading it whole", async () => {
    answer = { status: 200, body: JSON.stringify({ access_token: "t1", padding: "x".repeat(70 * 1024) }) };
    const got = await postTokenForm("https://auth.example.com/token", { grant_type: "client_credentials" });
    expect(got).toMatchObject({ ok: false, status: 200, error: "" });
    expect(got.ok ? "" : got.said).toMatch(/larger than 64 KB/);
  });

  // A hostile token server can answer any JSON at all: none of it may throw.
  it.each(["null", "42", "\"a string\"", "[1,2]", "true", "not json"])("reads an answer of %s as an empty one, judged by its status", async (body) => {
    for (const status of [200, 400, 500]) {
      answer = { status, body };
      expect(await postTokenForm("https://auth.example.com/token", { grant_type: "refresh_token" })).toEqual({ ok: false, status, error: "", said: "" });
    }
  });
});
