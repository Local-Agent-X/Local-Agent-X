/** The door's passwords: made strong here, kept only as scrypt hashes. */
import { randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import type { DoorSettings } from "./settings.js";

const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_BYTES = 32;
/** Each check takes about 32 MB; more waiting than this and the caller is told to retry. */
const MAX_WAITING = 8;

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, COST, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashDoorPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(16).toString("hex");
  return { salt, hash: (await derive(password, salt)).toString("hex") };
}

/** Easy to read out and type on a phone: no look-alike characters. About 98 bits. */
export function makeDoorPassword(): string {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const group = () => Array.from({ length: 5 }, () => letters[randomInt(letters.length)]).join("");
  return [group(), group(), group(), group()].join("-");
}

let waiting = 0;
let last: Promise<unknown> = Promise.resolve();

/** "busy" when too many checks are queued. One runs at a time, and an unknown
 *  name costs the same work, so the time taken does not say which names exist. */
export async function checkDoorPassword(settings: DoorSettings, name: string, password: string): Promise<boolean | "busy"> {
  if (waiting >= MAX_WAITING) return "busy";
  waiting++;
  const login = Object.hasOwn(settings.logins, name) ? settings.logins[name] : null;
  const run = last.then(() => derive(password, login?.salt ?? "no such sign-in"));
  last = run.catch(() => {});
  try {
    const key = await run;
    const expected = Buffer.from(login?.hash ?? "", "hex");
    return expected.length === key.length && timingSafeEqual(expected, key);
  } finally {
    waiting--;
  }
}
