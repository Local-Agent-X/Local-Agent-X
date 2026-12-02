/**
 * A personal agent's picture over HTTP: the user sets, replaces and removes it,
 * only a real PNG, JPEG or WebP is kept, the agent list carries its version,
 * and an agent can't change it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-avatar-routes-"));

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const personal = await import("../../agents/personal.js");
const avatar = await import("../../agents/personal-avatar.js");
const { PERSONAL_AGENTS_CHANGED_FRAME } = await import("../../agents/personal-agent-save.js");
const { handleAgentRoutes } = await import("./handlers.js");

type Args = Parameters<typeof handleAgentRoutes>;
const store = AgentTemplateStore.getInstance();
const broadcastAll = vi.fn();
let agentId = "";

const sharp = (await import("sharp")).default;
const solid = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: { r: 40, g: 110, b: 180 } } });
/** A real portrait-shaped PNG and a real JPEG, bigger than a kept face. */
const PNG = await solid(900, 1200).png().toBuffer();
const JPEG = await solid(640, 640).jpeg().withMetadata({ exif: { IFD0: { Copyright: "camera details" } } }).toBuffer();

async function call(method: string, path: string, body: Record<string, unknown> | undefined, role: Role = "user") {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = {
    status: 0, headers: {} as Record<string, unknown>, raw: Buffer.alloc(0) as Buffer,
    writeHead(status: number, headers?: Record<string, unknown>) { res.status = status; if (headers) res.headers = headers; return res; },
    end(chunk?: string | Buffer) { if (chunk) res.raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); return res; },
  };
  const ctx = { agentTemplateStore: store, broadcastAll } as unknown as ServerContext;
  await handleAgentRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  const text = res.raw.toString("utf8");
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* a picture, not JSON */ }
  return { status: res.status, headers: res.headers, raw: res.raw, body: json };
}

const path = () => `/api/personal-agents/${agentId}/avatar`;
const dataUrl = (bytes: Buffer, type = "image/png") => `data:${type};base64,${bytes.toString("base64")}`;

beforeEach(() => {
  agentId = personal.createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: "chat-steve-avatar-routes" }).id;
  broadcastAll.mockClear();
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) { avatar.removeAvatar(template.id); personal.deletePersonalAgent(template.id); }
});

describe("an agent's picture over HTTP", () => {
  it("has none at first: the list carries no version and the picture is a 404", async () => {
    expect(personal.listPersonalAgents(store).find((a) => a.id === agentId)?.avatar).toBeUndefined();
    expect((await call("GET", path(), undefined)).status).toBe(404);
  });

  it("the user sets one; it is kept as a square WebP face, the list carries its version, and the tabs are told", async () => {
    const saved = await call("PUT", path(), { image: dataUrl(PNG) });
    expect(saved.status).toBe(200);
    const version = saved.body.avatar as string;
    expect(version).toMatch(/^[0-9a-f]{12}$/);
    expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
    expect(personal.listPersonalAgents(store).find((a) => a.id === agentId)?.avatar).toBe(version);
    const got = await call("GET", path(), undefined);
    expect(got.status).toBe(200);
    expect(got.headers["Content-Type"]).toBe("image/webp");
    const kept = await sharp(got.raw).metadata();
    expect([kept.format, kept.width, kept.height]).toEqual(["webp", avatar.AVATAR_SIDE, avatar.AVATAR_SIDE]);
  });

  it("a new picture replaces the old one, whatever its kind, keeping nothing of the file but the picture; removing it brings the icon back", async () => {
    await call("PUT", path(), { image: dataUrl(PNG) });
    const before = personal.listPersonalAgents(store).find((a) => a.id === agentId)?.avatar;
    await call("PUT", path(), { image: JPEG.toString("base64") });
    expect(personal.listPersonalAgents(store).find((a) => a.id === agentId)?.avatar).not.toBe(before);
    const got = await call("GET", path(), undefined);
    expect(got.headers["Content-Type"]).toBe("image/webp");
    const kept = await sharp(got.raw).metadata();
    expect(kept.exif).toBeUndefined();
    expect(kept.width).toBe(avatar.AVATAR_SIDE);
    expect((await call("DELETE", path(), undefined)).status).toBe(200);
    expect((await call("GET", path(), undefined)).status).toBe(404);
    expect(personal.listPersonalAgents(store).find((a) => a.id === agentId)?.avatar).toBeUndefined();
  });

  it("keeps only a real picture: a file that only claims to be one, or one too big, is refused", async () => {
    const lie = await call("PUT", path(), { image: dataUrl(Buffer.from("<svg onload=alert(1)>"), "image/png") });
    expect(lie.status).toBe(400);
    expect(String(lie.body.error)).toMatch(/PNG, JPEG or WebP/);
    // The right first bytes, then nothing a picture is made of.
    const broken = Buffer.concat([PNG.subarray(0, 8), Buffer.from("not the rest of a png")]);
    expect(String((await call("PUT", path(), { image: broken.toString("base64") })).body.error)).toMatch(/could not be read/);
    const big = Buffer.concat([PNG, Buffer.alloc(avatar.AVATAR_MAX_BYTES)]);
    expect((await call("PUT", path(), { image: big.toString("base64") })).status).toBe(400);
    expect((await call("PUT", path(), { image: 7 })).status).toBe(400);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("an agent can see it but not set or remove it; an unknown agent is a 404", async () => {
    await call("PUT", path(), { image: dataUrl(PNG) });
    expect((await call("GET", path(), undefined, "agent")).status).toBe(200);
    expect((await call("PUT", path(), { image: dataUrl(JPEG) }, "agent")).status).toBe(403);
    expect((await call("DELETE", path(), undefined, "agent")).status).toBe(403);
    expect((await call("GET", "/api/personal-agents/tpl-nope/avatar", undefined)).status).toBe(404);
  });

  it("reads a picture's kind by its bytes", () => {
    expect(avatar.imageKindOf(PNG)).toBe("png");
    expect(avatar.imageKindOf(JPEG)).toBe("jpg");
    expect(avatar.imageKindOf(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp");
    expect(avatar.imageKindOf(Buffer.from("GIF89a"))).toBeNull();
  });
});
