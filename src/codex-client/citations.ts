/**
 * The source markers OpenAI's own web search leaves in a reply.
 *
 * The model cites a page as `\ue200cite\ue202turn1view0\ue201` (private-use
 * characters around an id only OpenAI can read). In a final answer the
 * Responses API swaps each one for a markdown link itself. In commentary (text
 * before a tool call) and in a function call's arguments it does not: the
 * marker stays, and a `response.output_text.annotation.added` event names the
 * page for its span, right after the piece that closes the marker. Captured
 * live on the ChatGPT sign-in (gpt-6.2-sol, 2026-12-22). Unread, the markers
 * showed in chats as `citeturn1view0`.
 *
 * So the swap is done here, in the form the API uses: `([host](url))`. A
 * marker no event explains is dropped, since it says nothing to anyone.
 */

/** Where an annotation says its span is, and the page it names. */
export interface UrlCitation {
  start: number;
  end: number;
  url: string;
}

/** A whole marker, with the one space before it so a dropped one leaves none. */
const MARKER = / ?\ue200[a-z_]+(?:\ue202[^\ue200-\ue202]*)+\ue201/;
/** The end of a text that may still turn out to be a marker. */
const MARKER_START = / ?\ue200(?:[a-z_]*|[a-z_]+(?:\ue202[^\ue200-\ue202]*)+)$/;
/** A space that a marker may follow in the next piece. */
const HELD_SPACE = / $/;

export class CitationState {
  private readonly byItem = new Map<string, UrlCitation[]>();
  private itemId = "";
  /** The current item's text up to `held`, for the spans' positions. */
  private before = "";
  private held = "";

  /** An annotation on an item: `item_id` names a message or a function call. */
  add(itemId: string, annotation: unknown): void {
    const a = annotation as { type?: unknown; url?: unknown; start_index?: unknown; end_index?: unknown } | undefined;
    if (a?.type !== "url_citation" || typeof a.url !== "string" || !/^https?:\/\//i.test(a.url)) return;
    if (typeof a.start_index !== "number" || typeof a.end_index !== "number") return;
    const known = this.byItem.get(itemId) ?? [];
    if (known.some((c) => c.start === a.start_index && c.url === a.url)) return;
    this.byItem.set(itemId, [...known, { start: a.start_index, end: a.end_index, url: a.url }]);
  }

  /** One piece of an item's text: what can be shown now. A marker is held until
   *  the next piece, since the event naming its page comes between the two. */
  text(itemId: string, delta: string): string {
    const earlier = itemId === this.itemId ? this.take(true) : this.end();
    if (itemId !== this.itemId) { this.itemId = itemId; this.before = ""; }
    this.held += delta;
    return earlier + this.take(false);
  }

  /** The text is over: everything still held, its markers settled. */
  end(): string {
    const out = this.take(true) + this.held.replace(MARKER_START, (m) => (m.includes("\ue202") ? "" : m));
    this.before += this.held;
    this.held = "";
    return out;
  }

  /** A finished function call's arguments (JSON) with their markers settled. */
  inArguments(itemId: string, args: string): string {
    let out = "";
    let at = 0;
    for (let m = MARKER.exec(args); m; m = MARKER.exec(args.slice(at))) {
      out += args.slice(at, at + m.index);
      const link = this.link(itemId, args.slice(0, at + m.index), m[0]);
      out += JSON.stringify(link).slice(1, -1);
      at += m.index + m[0].length;
    }
    return out + args.slice(at);
  }

  /** Move settled text out of `held`: all of it before a marker, and each whole
   *  marker once `settle` says its event has had its chance. */
  private take(settle: boolean): string {
    let out = "";
    const move = (length: number, shown: string) => { out += shown; this.before += this.held.slice(0, length); this.held = this.held.slice(length); };
    for (let m = MARKER.exec(this.held); m; m = MARKER.exec(this.held)) {
      move(m.index, this.held.slice(0, m.index));
      if (!settle) return out;
      move(m[0].length, this.link(this.itemId, this.before, m[0]));
    }
    const open = MARKER_START.exec(this.held) ?? HELD_SPACE.exec(this.held);
    const free = open ? open.index : this.held.length;
    move(free, this.held.slice(0, free));
    return out;
  }

  private link(itemId: string, before: string, marker: string): string {
    const space = marker.startsWith(" ") ? " " : "";
    const bare = marker.slice(space.length);
    // The API counts characters; JavaScript counts UTF-16 units, which differ
    // after an emoji. The marker itself has none.
    const lead = before + space;
    const starts = [lead.length, [...lead].length];
    const urls = (this.byItem.get(itemId) ?? [])
      .filter((c) => starts.includes(c.start) && c.end - c.start === bare.length)
      .map((c) => c.url);
    if (urls.length === 0) return "";
    return `${space}(${urls.map(markdownLink).join(", ")})`;
  }
}

function markdownLink(url: string): string {
  let host = url;
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { /* shown as it came */ }
  return `[${host}](${url.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`)})`;
}
