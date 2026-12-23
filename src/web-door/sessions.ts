/**
 * Who has signed in at the door: two signed cookies, nothing stored.
 *
 *   - The main one opens Agent X itself. Its __Host- name keeps it to the main
 *     address alone; no app's page can set or receive it.
 *   - The apps one opens the apps' addresses (addresses.ts), which are below
 *     the main one. An app is code the agent wrote, so what its address
 *     receives must not open Agent X: the signature covers which door it is for.
 *
 * The signature also covers the password's hash, so changing or removing a
 * sign-in ends every session it opened.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { DoorSettings } from "./settings.js";

export type DoorSide = "main" | "apps";

const COOKIE: Record<DoorSide, string> = { main: "__Host-lax_door", apps: "__Secure-lax_apps" };
const SESSION_SECONDS = 30 * 24 * 60 * 60;

function signature(settings: DoorSettings, side: DoorSide, name: string, expires: number): Buffer {
  return createHmac("sha256", settings.sessionKey)
    .update(JSON.stringify([side, name, expires, settings.logins[name].hash])).digest();
}

function cookieValue(settings: DoorSettings, side: DoorSide, name: string, now: number): string {
  const expires = Math.floor(now / 1000) + SESSION_SECONDS;
  return `${Buffer.from(name).toString("base64url")}~${expires}~${signature(settings, side, name, expires).toString("base64url")}`;
}

const appsDomain = (settings: DoorSettings) => new URL(settings.address).hostname;

export function signInCookies(settings: DoorSettings, name: string, now = Date.now()): string[] {
  const rest = `Path=/; Max-Age=${SESSION_SECONDS}; Secure; HttpOnly; SameSite=Lax`;
  return [
    `${COOKIE.main}=${cookieValue(settings, "main", name, now)}; ${rest}`,
    `${COOKIE.apps}=${cookieValue(settings, "apps", name, now)}; Domain=${appsDomain(settings)}; ${rest}`,
  ];
}

export function signOutCookies(settings: DoorSettings): string[] {
  const rest = "Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax";
  return [`${COOKIE.main}=; ${rest}`, `${COOKIE.apps}=; Domain=${appsDomain(settings)}; ${rest}`];
}

const cookiesOf = (header: string | undefined) => (header ?? "").split(";").map((part) => part.trim()).filter(Boolean);
const nameOf = (cookie: string) => cookie.slice(0, cookie.indexOf("="));

/** The name signed in, or null. */
export function signedInName(settings: DoorSettings, side: DoorSide, header: string | undefined, now = Date.now()): string | null {
  for (const cookie of cookiesOf(header)) {
    if (nameOf(cookie) !== COOKIE[side]) continue;
    const [encoded, expiry, mac] = cookie.slice(cookie.indexOf("=") + 1).split("~");
    const name = Buffer.from(encoded ?? "", "base64url").toString();
    const expires = Number(expiry);
    if (!mac || !Object.hasOwn(settings.logins, name) || !(expires > now / 1000)) continue;
    const given = Buffer.from(mac, "base64url");
    const expected = signature(settings, side, name, expires);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return name;
  }
  return null;
}

/** The Cookie header without the door's own: nothing behind it needs them. */
export function withoutDoorCookies(header: string | undefined): string | undefined {
  const own = Object.values(COOKIE);
  return cookiesOf(header).filter((cookie) => !own.includes(nameOf(cookie))).join("; ") || undefined;
}
