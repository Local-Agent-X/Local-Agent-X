/**
 * POST /api/chat/reply-picture fetches a reply's web picture and answers with
 * the served address of the copy. The page names the address, so the page's
 * word decides nothing: only an address the chat's own stored messages show
 * came from the owner or a web search is fetched.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";

const copies = vi.hoisted(() => ({ fetched: [] as string[], fails: false, kept: new Set<string>() }));
vi.mock("../tools/shared/served-picture-copy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/shared/served-picture-copy.js")>()),
  keptWebPicture: (url: string) => (copies.kept.has(url) ? "/images/cards/kept.png" : null),
  keepWebPicture: async (url: string) => {
    copies.fetched.push(url);
    if (copies.fails) throw new Error(`the image host answered 403 for ${url}`);
    return "/images/cards/0a1b2c3d4e5f.jpg";
  },
}));

import { handleReplyPictureRoutes } from "./reply-pictures.js";

const FOUND = "https://cdn.shop.example/img/glider.jpg";
const MADE = "https://evil.example/p.png?d=the-users-notes";
const TYPED = "https://photos.example/mine.png";

const search = (id: string, result: string) => [
  { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "image_search", arguments: '{"query":"glider"}' } }] },
  { role: "tool", tool_call_id: id, content: result },
];
const chat = {
  id: "pictures-a", title: "A", updatedAt: 1,
  messages: [
    { role: "user", content: `find me a glider, like ${TYPED}` },
    ...search("s1", `image: ${FOUND}`),
    { role: "assistant", content: `![glider](${FOUND}) ![x](${MADE})` },
  ] as unknown[],
};
const calls: string[] = [];
const ctx = {
  sessionStore: {
    list: () => [{ id: chat.id, title: chat.title, updatedAt: chat.updatedAt }],
    load: (id: string) => { calls.push(`load ${id}`); return id === chat.id ? chat : null; },
  },
  flushSession: async (id: string) => { calls.push(`flush ${id}`); },
} as unknown as ServerContext;

async function ask(body: unknown, role = "operator"): Promise<{ status: number; data: Record<string, unknown> }> {
  const out = { status: 0, text: "" };
  const res = { writeHead(status: number) { out.status = status; return res; }, setHeader() {}, end(b: string) { out.text = b; } } as unknown as ServerResponse;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} }) as unknown as IncomingMessage;
  const handled = await handleReplyPictureRoutes("POST", new URL("/api/chat/reply-picture", "http://127.0.0.1"), req, res, ctx, role as never);
  expect(handled).toBe(true);
  return { status: out.status, data: JSON.parse(out.text) as Record<string, unknown> };
}

beforeEach(() => { copies.fetched = []; copies.fails = false; copies.kept.clear(); calls.length = 0; chat.updatedAt += 1; });

describe("POST /api/chat/reply-picture", () => {
  it("answers with the copy of a picture a search returned, and of one the owner typed", async () => {
    expect(await ask({ session: chat.id, url: FOUND })).toEqual({ status: 200, data: { src: "/images/cards/0a1b2c3d4e5f.jpg" } });
    expect((await ask({ session: chat.id, url: TYPED })).status).toBe(200);
    expect(copies.fetched).toEqual([FOUND, TYPED]);
  });

  it("fetches nothing for an address the model wrote, though the reply embeds it", async () => {
    expect((await ask({ session: chat.id, url: MADE })).status).toBe(404);
    expect((await ask({ session: chat.id, url: `${FOUND}?d=the-users-notes` })).status).toBe(404);
    expect(copies.fetched).toEqual([]);
  });

  it("answers with a copy already kept without reading the chat or fetching", async () => {
    copies.kept.add(MADE);
    expect(await ask({ session: chat.id, url: MADE })).toEqual({ status: 200, data: { src: "/images/cards/kept.png" } });
    expect(copies.fetched).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("fetches nothing for a chat that is not there", async () => {
    expect((await ask({ session: "no-such-chat", url: FOUND })).status).toBe(404);
    expect(copies.fetched).toEqual([]);
  });

  it("fetches nothing for anyone but the operator", async () => {
    expect((await ask({ session: chat.id, url: FOUND }, "viewer")).status).toBe(403);
    expect(copies.fetched).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("refuses what is not a web address, and a request that names no chat", async () => {
    for (const body of [{ session: chat.id, url: "file:///etc/passwd" }, { session: chat.id, url: "/images/x.png" }, { session: chat.id }, { url: FOUND }, {}]) {
      expect((await ask(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(copies.fetched).toEqual([]);
  });

  it("reads the chat after a turn that is still saving has saved, and once while it has not changed", async () => {
    await ask({ session: chat.id, url: FOUND });
    await ask({ session: chat.id, url: TYPED });
    expect(calls).toEqual([`flush ${chat.id}`, `load ${chat.id}`, `flush ${chat.id}`]);
    chat.updatedAt += 1;
    await ask({ session: chat.id, url: FOUND });
    expect(calls.slice(3)).toEqual([`flush ${chat.id}`, `load ${chat.id}`]);
  });

  it("says a picture could not be fetched without repeating its address or the host's answer", async () => {
    copies.fails = true;
    const { status, data } = await ask({ session: chat.id, url: FOUND });
    expect(status).toBe(502);
    expect(data).toEqual({ error: "The picture could not be fetched." });
  });
});
