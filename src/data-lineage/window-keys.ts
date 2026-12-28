/**
 * Data Lineage — window keys: which windows of a text cannot be a recorded one
 *
 * Hashing every window of a long text takes seconds, so a search asks a cheap
 * question first. Each window gets a 32-bit key, carried forward from the
 * window before it, and only a window whose key was recorded is hashed. Equal
 * windows have equal keys, so nothing that could match is passed over; the
 * digest (fingerprint.ts) still decides every match.
 *
 * The keys rest on a secret drawn when the process starts. Without it a page
 * could be written whose windows all share one key, and every one would be
 * hashed. For two different windows, whatever their text, the chance over the
 * secret that their keys are equal is at most SHINGLE_WIDTH / PRIME, about one in
 * three million (two different polynomials of that degree agree on at most that
 * many points of a prime field; for a power of two instead of a prime there are
 * texts that collide under every secret).
 *
 * Keys never leave the process: they are held beside the fingerprint array they
 * were made with, not in the entry. A list that came from elsewhere (a
 * container's frame, a clone in the egress worker) has none.
 */

import { randomInt } from "node:crypto";

/** Characters in one window. Wide enough that a window is unlikely to recur in
 *  unrelated prose (no false match), narrow enough that a quoted chunk of the
 *  secret still produces at least one shared window. */
export const SHINGLE_WIDTH = 24;

/** The largest prime under 2^26: a product of two remainders, plus what is
 *  added to it below, is still a whole number a double holds exactly. */
const PRIME = 67_108_859;

function remainder(value: number): number {
  const rest = value - Math.floor(value * (1 / PRIME)) * PRIME;
  return rest < 0 ? rest + PRIME : rest >= PRIME ? rest - PRIME : rest;
}

/** What takes the leaving character's share back out: minus base^SHINGLE_WIDTH. */
function withdrawing(base: number): number {
  let power = 1;
  for (let i = 0; i < SHINGLE_WIDTH; i++) power = remainder(power * base);
  return PRIME - power;
}

const FIRST = randomInt(0x10000, PRIME);
const SECOND = randomInt(0x10000, PRIME);
const FIRST_OUT = withdrawing(FIRST);
const SECOND_OUT = withdrawing(SECOND);

/** A surrogate half is hashed as U+FFFD (that is what a lone one is in UTF-8),
 *  so it is keyed as one too: windows with equal digests have equal keys. */
const keyedUnit = (unit: number): number => ((unit & 0xf800) === 0xd800 ? 0xfffd : unit);

/** The key of each window of one text, read one character at a time. */
export class WindowKeys {
  private first = 0;
  private second = 0;

  /** The key of the window ending at `end`; call it for every index from 0.
   *  Before SHINGLE_WIDTH characters are in, it is no window's key. */
  advance(text: string, end: number): number {
    const entering = keyedUnit(text.charCodeAt(end));
    const leaving = end < SHINGLE_WIDTH ? 0 : keyedUnit(text.charCodeAt(end - SHINGLE_WIDTH));
    this.first = remainder(this.first * FIRST + entering + leaving * FIRST_OUT);
    this.second = remainder(this.second * SECOND + entering + leaving * SECOND_OUT);
    // All 26 bits of the first, which the bound above is about, and 6 of the second.
    return (this.first | (this.second << 26)) >>> 0;
  }
}

const keysByList = new WeakMap<readonly string[], Uint32Array>();

/** Keep the keys of a list of fingerprints, in its order. The list must not
 *  change afterwards. */
export function rememberKeys(fingerprints: readonly string[], keys: readonly number[]): void {
  keysByList.set(fingerprints, Uint32Array.from(keys));
}

/** The keys made with this list in this process; undefined for a list that
 *  came from outside it, or a copy of one. */
export function keysOf(fingerprints: readonly string[]): Uint32Array | undefined {
  return keysByList.get(fingerprints);
}
