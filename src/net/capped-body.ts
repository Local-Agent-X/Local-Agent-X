/**
 * Reading a reply body whole without trusting its size: the bytes are counted
 * as they arrive and the read stops past a cap, so a server cannot make this
 * process hold more than the caller allowed. Shared by every caller that reads
 * an answer from a server it does not control (a remote MCP server's replies,
 * an authorization server's metadata and token answers).
 */

/** A body over its cap; the reader stopped there. */
export class ReplyTooLarge extends Error {
  constructor(readonly capBytes: number) {
    const size = capBytes >= 1024 * 1024 ? `${Math.round(capBytes / 1024 / 1024)} MB` : `${Math.round(capBytes / 1024)} KB`;
    super(`The server's reply exceeded ${size}`);
    this.name = "ReplyTooLarge";
  }
}

/** A whole body as text, refused (ReplyTooLarge) past `maxBytes`. No body reads as "". */
export async function readCappedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!body) return "";
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new ReplyTooLarge(maxBytes);
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.cancel().catch(() => { /* the body is already done or failed */ });
  }
}
