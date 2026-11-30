// Text a remote MCP server wrote, as this client keeps or logs it. The server
// is someone else's code: whatever it writes (an error, a tool name, a
// notification method) is untrusted. Its transport has already masked every
// secret it sends out of it (remote-transport-base.ts); this is what a Settings row
// keeps of it, and the one way it enters a log line: every control, line-break,
// zero-width and direction character replaced, so it can neither forge a
// second line nor turn the line around, and cut to a bound. A line the
// server's messages set off (a notification, a request this client refused to
// answer) is written at most once a minute, so neither can the server flood
// the log.

/** How much text a server wrote a row keeps, and a log line quotes. */
export const MCP_SERVER_TEXT_MAX = 500;

/** Server-written text cut to `max` characters. */
export function capMcpServerText(text: string, max = MCP_SERVER_TEXT_MAX): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * A character that would break a log line or turn the text around: a C0 or
 * C1 control (CR, LF and NEL among them), a zero-width or direction mark, the
 * line and paragraph separators, a direction embedding, override or isolate,
 * or a byte-order mark.
 */
function unshowable(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0;
  return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x061c || (c >= 0x200b && c <= 0x200f)
    || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff;
}

/** Server-written text as one log line may quote it: on one line, nothing in it turned around, cut to `max`. */
export function mcpServerTextForLog(text: string, max = MCP_SERVER_TEXT_MAX): string {
  return capMcpServerText([...text].map(ch => (unshowable(ch) ? "?" : ch)).join(""), max);
}

/** The least time between two lines of one kind that a server's messages make this client write. */
export const MCP_SERVER_DRIVEN_LOG_INTERVAL_MS = 60_000;

/**
 * One kind of log line a server's messages make this client write, at most
 * once per interval: the ones in between are counted, and the next line says
 * how many it stands for. A server that sends a thousand messages in a second
 * costs one line, not a thousand. The interval is measured with
 * performance.now(), so a wall-clock jump back cannot silence the line until
 * the clock catches up, nor a jump ahead let one through early.
 */
export class McpServerDrivenLog {
  private lastAt = -Infinity;
  private folded = 0;

  constructor(
    private readonly write: (line: string) => void,
    private readonly intervalMs = MCP_SERVER_DRIVEN_LOG_INTERVAL_MS,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Writes `line` (this client's words, or server text made safe) now, or counts it toward the next one. */
  note(line: string): void {
    const at = this.now();
    if (at - this.lastAt < this.intervalMs) { this.folded++; return; }
    const more = this.folded > 0 ? ` (${this.folded} more like it since the last such line)` : "";
    this.lastAt = at;
    this.folded = 0;
    this.write(`${line}${more}`);
  }
}
