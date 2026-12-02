/**
 * A personal agent's picture: the face the user gave it, drawn on its card in
 * the Agents hub, its row in the sidebar and on the phone. One file per agent
 * under the data dir (`agent-avatars/<agentId>.webp`, older ones may be .png or
 * .jpg); none until the user sets one, when its icon is drawn instead.
 *
 * What this module owns: checking a picture the user hands over (a PNG, JPEG
 * or WebP by its own bytes, not by what it claims to be, 1.5 MB at most),
 * keeping it, reading it back, and the version a client uses to know it changed.
 * Set and removed only by the user (routes/agents/personal-avatar.ts).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";

export const AVATAR_MAX_BYTES = 1.5 * 1024 * 1024;
/** A kept picture is a square this many pixels a side at most. */
export const AVATAR_SIDE = 512;

const TYPES = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" } as const;
type Ext = keyof typeof TYPES;

/** Agent ids are `tpl-…`; anything else names no file of ours. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;

const dir = (): string => join(getLaxDir(), "agent-avatars");

/** What the bytes are, by their signature; null for anything but the three kinds. */
export function imageKindOf(bytes: Buffer): Ext | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

function fileOf(agentId: string): { path: string; ext: Ext } | null {
  if (!SAFE_ID.test(agentId) || !existsSync(dir())) return null;
  for (const ext of Object.keys(TYPES) as Ext[]) {
    const path = join(dir(), `${agentId}.${ext}`);
    if (existsSync(path)) return { path, ext };
  }
  return null;
}

/** The picture's version: changes whenever the picture does, so a client can
 *  keep one and ask again only for a new one. Undefined when it has none. */
export function avatarVersionOf(agentId: string): string | undefined {
  const file = fileOf(agentId);
  if (!file) return undefined;
  const stat = statSync(file.path);
  return createHash("sha256").update(`${file.ext}:${stat.size}:${stat.mtimeMs}`).digest("hex").slice(0, 12);
}

/** The picture's bytes and type, or null when it has none. */
export function readAvatar(agentId: string): { bytes: Buffer; type: string } | null {
  const file = fileOf(agentId);
  return file ? { bytes: readFileSync(file.path), type: TYPES[file.ext] } : null;
}

/** Keep a picture the user chose: a data URL or bare base64 of a PNG, JPEG or
 *  WebP. It is kept as a square WebP of AVATAR_SIDE pixels at most, its middle
 *  square, turned upright, with nothing else of the file kept (a phone photo's
 *  location and camera details go). Returns its version, or why it was refused. */
export async function saveAvatar(agentId: string, image: unknown): Promise<{ version: string } | { error: string }> {
  if (!SAFE_ID.test(agentId)) return { error: "No such agent" };
  if (typeof image !== "string" || image === "") return { error: "image is the picture, as a data URL" };
  const base64 = image.replace(/^data:[^,]*;base64,/, "");
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0) return { error: "That is not a picture" };
  if (bytes.length > AVATAR_MAX_BYTES) return { error: `The picture is too big (${Math.round(AVATAR_MAX_BYTES / 1024 / 1024 * 10) / 10} MB at most)` };
  if (!imageKindOf(bytes)) return { error: "Only a PNG, JPEG or WebP picture can be an agent's face" };
  let face: Buffer;
  try {
    const sharp = (await import("sharp")).default;
    face = await sharp(bytes).rotate().resize({ width: AVATAR_SIDE, height: AVATAR_SIDE, fit: "cover", withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
  } catch {
    return { error: "That picture could not be read" };
  }
  mkdirSync(dir(), { recursive: true });
  removeAvatar(agentId);
  writeFileSync(join(dir(), `${agentId}.webp`), face);
  return { version: avatarVersionOf(agentId)! };
}

/** Remove its picture (its icon is drawn again). True when there was one. */
export function removeAvatar(agentId: string): boolean {
  if (!SAFE_ID.test(agentId) || !existsSync(dir())) return false;
  let removed = false;
  for (const name of readdirSync(dir())) {
    if (name.startsWith(`${agentId}.`)) { rmSync(join(dir(), name), { force: true }); removed = true; }
  }
  return removed;
}
