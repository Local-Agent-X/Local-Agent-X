/** Object keys that reach the prototype instead of naming data: no JSON a client
 *  sends may use one, at any depth. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Whether parsed JSON uses a reserved key anywhere in it. */
export function usesReservedKey(json: unknown): boolean {
  const left = [json];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value !== "object" || value === null) continue;
    if (!Array.isArray(value) && Object.keys(value).some((key) => RESERVED_KEYS.has(key))) return true;
    for (const inner of Object.values(value)) left.push(inner);
  }
  return false;
}
