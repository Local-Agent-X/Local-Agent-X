/**
 * A reply that reaches LAX in several parts within one model call: the model
 * says what it will do, the provider runs its own search (or the Claude CLI
 * its tools), and the model writes on. Each part is a paragraph of its own,
 * but the wire puts nothing between them, and joined as they came they read
 * "...verify its release date.The official page lists..." (2026-12-22).
 *
 * The parser of each wire says where a part begins, from that wire's own
 * boundary; this adds the paragraph break when neither side has a line break.
 * How each provider's stream meets this is listed in reply-parts.test.ts.
 */
export class ReplyParts {
  private tail = "";
  private atStart = false;

  /** What is shown next is a new part of the reply. */
  begin(): void { this.atStart = true; }

  /** `text` as it is to be shown. */
  show(text: string): string {
    if (!text) return "";
    const joined = this.atStart && this.tail !== "" && !/\n\s*$/.test(this.tail) && !/^\s*\n/.test(text) ? `\n\n${text}` : text;
    this.atStart = false;
    this.tail = (this.tail + text).slice(-20);
    return joined;
  }
}
