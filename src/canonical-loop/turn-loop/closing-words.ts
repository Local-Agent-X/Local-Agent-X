/**
 * What a model call said after the last tool that ran inside it: a provider's
 * own search, or a tool the Claude CLI ran. Those never appear as tool calls,
 * so the call looks like one uninterrupted text, and "I'll search for it" at
 * its top read as a promise left open although the search and the answer both
 * followed (every searching GPT reply that opened with a plan was asked again
 * and answered twice, 2026-12-22). A check on how a reply ENDS reads this.
 */
export class ClosingWords {
  private said = "";
  private from: number | undefined;

  heard(chunk: unknown): void {
    const delta = (chunk as { delta?: unknown } | null)?.delta;
    if (typeof delta === "string") this.said += delta;
  }

  toolRan(): void { this.from = this.said.length; }

  /** The adapter took back part of what it streamed. */
  replaced(text: string): void {
    if (this.from !== undefined && !text.startsWith(this.said.slice(0, this.from))) this.from = undefined;
    this.said = text;
  }

  /** Undefined when no tool ran inside the call, or the adapter streamed
   *  nothing to place it in: all of the text is its close.
   *  Empty when nothing was said after the last one. */
  text(): string | undefined {
    return this.from === undefined || !this.said ? undefined : this.said.slice(this.from);
  }
}
