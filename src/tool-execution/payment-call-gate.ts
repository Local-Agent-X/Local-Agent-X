/**
 * A call that spends or moves money is put to the owner, under every autonomy
 * profile and in command too (the owner, 2026-12-26). Judged by where it goes
 * and what it does there, never by its words:
 *   - a raw API request (a tool whose result is an HTTP body) that isn't a
 *     read, to a payment company's host (net/payment-companies.ts) or to a
 *     purchase of a connected service (integrations/money-writes.ts);
 *   - a tool of an MCP server that lives on a payment company's host, unless
 *     that server marks it read-only (mcp-client/tool-facts.ts).
 *
 * What this cannot know: an API or a local MCP server nobody has listed, and
 * what a shell command sends. A read made with POST (Plaid's) asks, and so
 * does a payment company's test mode: the request says neither in a way that
 * can be relied on.
 */
import { moneyHostOf, moneyHostOfUrl } from "../net/payment-companies.js";
import { bodyDecides, moneyWriteOf, onlyReads } from "../integrations/money-writes.js";
import { mcpWriteHosts } from "../mcp-client/tool-facts.js";
import { destinationSpecsOf, isMcpServerTool, outputOf, requestMethodOf } from "../tool-registry.js";
import type { DestinationSpec } from "../tool-policy/tool-policies.types.js";
import { createHash } from "node:crypto";
import { readBodyFile } from "../tools/http-body-file.js";
import type { ToolCallContext } from "./context.js";
import { addAsk } from "./standing-asks.js";

const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return url; } };

/** Why the call spends or moves money, for the card; null when it doesn't.
 *  `bodyInFile` reads a body the call takes from a file; undefined when it
 *  can't be, and then a call the body would decide asks. */
export function paymentCallReason(name: string, args: Record<string, unknown>, bodyInFile: () => string | undefined = () => undefined): string | null {
  if (isMcpServerTool(name)) {
    const company = mcpWriteHosts(name).map(moneyHostOf).find(Boolean);
    return company ? `This uses a tool of ${company}, which holds or moves money, and ${company} doesn't mark it as one that only reads.` : null;
  }
  if (outputOf(name) !== "http-body") return null;
  const method = requestMethodOf(name, args);
  const site = destinationSpecsOf(name, args)?.find((d): d is DestinationSpec & { to: "site" } => d.to === "site");
  if (method === undefined || !site) return null;
  const url = String(args[site.arg] ?? "");
  const company = onlyReads(method) ? null : moneyHostOfUrl(url);
  if (company) return `This sends a ${method} to ${hostOf(url)}. ${company} holds or moves money.`;
  // Where the body decides, a file's is read before anything is judged.
  const body = args.body_file ? (bodyDecides(url) ? bodyInFile() : undefined) : args.body;
  const service = moneyWriteOf({ url, method, body, unread: !!args.body_file && body === undefined });
  return service ? `This sends a ${method} to ${hostOf(url)}, which can charge you or move money through ${service}.` : null;
}

/**
 * Judge the call and ask. A body from a file is read here, once: that text is
 * what was judged, what the person is shown (http-body-file.ts heldBodyShown)
 * and what is sent. A yes is to that text, so a draft approved after its file
 * changed asks again.
 */
export function paymentCallGate(ctx: Pick<ToolCallContext, "tc" | "args" | "asks" | "sessionId">): void {
  // A hook that rewrote the call sends it through here again: what was read
  // for the call it was says nothing of the one it is.
  ctx.args._bodyRead = undefined;
  ctx.asks = ctx.asks?.filter((ask) => ask.kind !== "money" || ask.about === undefined);
  const fromFile = (): string | undefined => {
    const read = (ctx.args._bodyRead ??= readBodyFile(ctx.args, ctx.sessionId) ?? undefined) as ReturnType<typeof readBodyFile>;
    return read && "body" in read ? read.body : undefined;
  };
  const reason = paymentCallReason(ctx.tc.name, ctx.args, fromFile);
  if (!reason) return;
  const sends = ctx.args.body_file ? fromFile() ?? "" : undefined;
  addAsk(ctx, "money", reason, false, sends === undefined ? undefined : createHash("sha256").update(sends).digest("hex"));
}
