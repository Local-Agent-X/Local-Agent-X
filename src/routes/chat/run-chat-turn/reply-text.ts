import { sanitizeModelOutput } from "../../../providers/output-sanitize.js";

/**
 * A reply as its reader receives it across tool rounds: the model's text, a
 * paragraph break once tools ran, then its next text. The chat reducer draws
 * the same break (public/js/chat-stream-reducer.js); this is the server's
 * copy, shared by every surface that assembles the reply from stream events —
 * the delivery mirror (event-wiring.ts) and the messaging channels
 * (server/inbound-channel-runner.ts). Appending raw deltas ran the rounds
 * together: "…Let me remove it.Fair point — you never said that."
 * (qwen3.6:27b eval, 2026-10-13; the same bytes a Telegram user received).
 */
export class ReplyText {
  private text = "";
  private toolsSinceText = false;
  private marked = 0;
  private toolsSinceMark = false;

  append(delta: string): void {
    this.add(delta, this.toolsSinceText && delta !== "");
    this.toolsSinceText = false;
  }

  /** A tool started or finished, or an error was said: the next text opens a new paragraph. */
  toolBoundary(): void {
    this.toolsSinceText = true;
    this.toolsSinceMark = true;
  }

  private add(text: string, paragraph: boolean): void {
    if (paragraph && this.text && !this.text.endsWith("\n") && !text.startsWith("\n")) this.text += "\n\n";
    this.text += text;
  }

  /** What is said so far stays: takeBack goes no further back than this. */
  mark(): void {
    this.marked = this.text.length;
    this.toolsSinceMark = this.toolsSinceText;
  }

  get sinceMark(): string {
    return this.text.slice(this.marked);
  }

  /** `text` in place of what was said since the mark. `opened`: with none, the
   *  paragraph the next words belong in is opened now, for a reader told only
   *  this text, who no longer knows a tool ran before them. */
  takeBack(text: string, opened: boolean): void {
    this.text = this.text.slice(0, this.marked);
    this.add(text, this.toolsSinceMark && (text !== "" || opened));
    this.toolsSinceText = false;
  }

  /** The error line the chat draws into the reply; what is said next is a paragraph of
   *  its own. The line stays when the next step is taken back. */
  errorLine(line: string): void {
    if (!this.text.endsWith(line)) this.text += line;
    this.toolBoundary();
    this.mark();
  }

  /** wrap_up's recap: the turn's closing answer, which the chat draws as the
   *  reply's last paragraph (tools/wrap-up.ts). A turn that answered only in
   *  its recap streams no text at all, so a reader built from the stream alone
   *  got nothing. */
  closingRecap(recap: string): void {
    const text = recap.trim();
    if (!text) return;
    this.toolBoundary();
    this.append(text);
  }

  /** The whole reply replaced (an adapter's final text, a repair pass). */
  set(text: string): void {
    this.text = text;
    this.toolsSinceText = false;
  }

  /** The final delivery pass, over this reader's own text. The chat's repaired
   *  text is the owner's: it holds the error lines the chat shows. Whether it
   *  changed anything. The pass trims the end: a paragraph opened there stays open. */
  repair(): boolean {
    const clean = sanitizeModelOutput(this.text, "delivery");
    const changed = clean !== this.text;
    if (changed && this.text.endsWith("\n\n")) this.toolsSinceText = true;
    this.text = clean;
    return changed;
  }

  get value(): string {
    return this.text;
  }
}

/** What a phone is to hold once its reply is cleaned. It holds the text `sent`, in
 *  blocks its tools divide, and a `replace` keeps the blocks it agrees with and puts
 *  the rest in the first one it does not. So up to the first change the text is as it
 *  was sent; from there it is `cleaned`, which has the paragraph breaks of `drawn`
 *  (`sent` with them), since those blocks become one. */
export function heldOnceCleaned(sent: string, drawn: string, cleaned: string): string {
  let at = 0, held = 0;
  while (at < drawn.length && drawn[at] === cleaned[at]) {
    if (drawn[at] === sent[held]) held += 1; // else a break that was drawn, not sent
    at += 1;
  }
  return sent.slice(0, held) + cleaned.slice(at);
}
