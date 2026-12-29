/**
 * Answering with a strong ETag, and with 304 when the asker already holds those bytes: an
 * app opened again, above all on a phone far away, then downloads only what changed.
 *
 * The tag is a hash of the very bytes the answer would carry, taken after whatever was
 * written into them for this request (an app page's scripts and tokens). So it cannot
 * outlive a change to the file, to an injected script or to a token, and never rests on a
 * file's time or size. A page that differs on every answer has no use for one.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";

/** Whether an `If-None-Match` names `etag` (RFC 9110 §13.1.2). A proxy that compressed the
 *  answer may have marked the tag weak; it still names the same content. */
function namesTag(ifNoneMatch: string | undefined, etag: string): boolean {
  return (ifNoneMatch ?? "").split(",").some((named) => {
    const tag = named.trim();
    return tag === "*" || tag.replace(/^W\//, "") === etag;
  });
}

/** Send `body` as a 200, or a 304 without it. The 304 carries `headers` too: a page's
 *  security policy names ports that can have changed since the copy was made. */
export function sendTagged(req: IncomingMessage, res: ServerResponse, headers: OutgoingHttpHeaders, body: string | Buffer): void {
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  const held = namesTag(req.headers["if-none-match"], etag);
  res.writeHead(held ? 304 : 200, { ...headers, ETag: etag });
  res.end(held ? undefined : body);
}
