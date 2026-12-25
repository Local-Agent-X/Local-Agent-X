// Tiny shared utilities. extractTextField probes the common content shapes
// (string, {text}) for canonical messages; unlike extractText in
// ../../turn-loop/content-extract.ts it never reads a row's `result`. The
// tool-args JSON guard every adapter uses is parseArgs in ../tool-call-text-repair.ts.

export function extractTextField(c: unknown): string {
  if (c == null) return "";
  if (typeof c === "string") return c;
  if (typeof c === "object" && "text" in (c as Record<string, unknown>)) {
    const v = (c as { text?: unknown }).text;
    return typeof v === "string" ? v : "";
  }
  return "";
}
