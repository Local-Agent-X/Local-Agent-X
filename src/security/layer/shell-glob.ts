/** The names a last-segment glob (`*.ts`) matches, the way a shell expands it:
 *  `*` and `?` within one name, and a leading dot only when written. A bracket
 *  set matches nothing here. */
export function shellGlobMatches(pattern: string, names: readonly string[]): string[] {
  if (/[[\]]/.test(pattern)) return [];
  const source = pattern.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/\\\\]*").replace(/\?/g, "[^/\\\\]");
  const re = new RegExp(`^${source}$`, process.platform === "win32" ? "i" : "");
  return names.filter((name) => re.test(name) && (pattern.startsWith(".") || !name.startsWith(".")));
}
