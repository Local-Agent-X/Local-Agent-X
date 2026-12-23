/** Wrong passwords per visitor. Only the visitor who fails is held: a hold on
 *  the name itself would let a stranger lock the owner out. */
import { isIPv6 } from "node:net";

const MAX_TRIES = 10;
const WINDOW_MS = 15 * 60_000;
const MAX_REMEMBERED = 10_000;

/** One home or server holds a whole IPv6 /64, so it counts as one visitor. */
function visitorKey(address: string): string {
  if (!isIPv6(address)) return address;
  const [front, back = ""] = address.toLowerCase().split("::");
  const head = front ? front.split(":") : [];
  const tail = back ? back.split(":") : [];
  const groups = address.includes("::") ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

export class SignInTries {
  private readonly tries = new Map<string, { count: number; until: number }>();

  blocked(address: string, now = Date.now()): boolean {
    const seen = this.tries.get(visitorKey(address));
    return !!seen && seen.until > now && seen.count >= MAX_TRIES;
  }

  failed(address: string, now = Date.now()): void {
    const key = visitorKey(address);
    const seen = this.tries.get(key);
    if (seen && seen.until > now) { seen.count++; return; }
    if (this.tries.size >= MAX_REMEMBERED) {
      for (const [other, entry] of this.tries) if (entry.until <= now) this.tries.delete(other);
      if (this.tries.size >= MAX_REMEMBERED) this.tries.delete(this.tries.keys().next().value!);
    }
    this.tries.set(key, { count: 1, until: now + WINDOW_MS });
  }

  succeeded(address: string): void {
    this.tries.delete(visitorKey(address));
  }
}
