/**
 * What the web door is told: the public address, the people who may sign in
 * and the key their sessions are signed with. One file, web-door.json in the
 * data dir (0600). No file, no door.
 *
 * Read on every use, not cached: a sign-in added or removed from the command
 * line (manage.ts) counts from the next request, with no restart.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeSecretFileAtomic } from "../auth/secret-file.js";
import { getLaxDir } from "../lax-data-dir.js";

export const DEFAULT_DOOR_PORT = 7090;

/** A sign-in name: it travels in a cookie and is typed by a person. */
export const LOGIN_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

const settingsSchema = z.object({
  /** The https address people open, with nothing after the host. */
  address: z.string().refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    } catch { return false; }
  }, "must be an https address with nothing after the name, like https://agent.example.com"),
  /** Where the door listens on this machine, for the HTTPS server in front. */
  port: z.number().int().min(1).max(65535).default(DEFAULT_DOOR_PORT),
  sessionKey: z.string().min(32),
  logins: z.record(z.string().regex(LOGIN_NAME), z.object({ salt: z.string(), hash: z.string() })),
});

export type DoorSettings = z.infer<typeof settingsSchema>;

export function doorSettingsPath(): string {
  return join(getLaxDir(), "web-door.json");
}

/** Null when there is no file. A file that cannot be used throws: a door that
 *  guessed at its own rules would be worse than none. */
export function readDoorSettings(): DoorSettings | null {
  const path = doorSettingsPath();
  if (!existsSync(path)) return null;
  return settingsSchema.parse(JSON.parse(readFileSync(path, "utf-8")));
}

export function writeDoorSettings(settings: DoorSettings): void {
  writeSecretFileAtomic(doorSettingsPath(), JSON.stringify(settingsSchema.parse(settings), null, 2));
}

export function newDoorSettings(address: string, port = DEFAULT_DOOR_PORT): DoorSettings {
  return settingsSchema.parse({ address, port, sessionKey: randomBytes(32).toString("hex"), logins: {} });
}
