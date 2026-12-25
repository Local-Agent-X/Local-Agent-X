// The served tools as a caller receives them: each call, already checked by
// the listener (the peer's token) and rpc-server.ts (a served tool, its
// arguments an object), is run for that peer and answered as an MCP tool
// result: `ask` (peer-turn.ts), and task_status and task_stop on the
// caller's own tasks (peer-task-tools.ts), all three in the same shape. The answer is text a model reads first: a short header with the
// status, then the reply. `structuredContent` carries the header's fields and
// the reply's length, never the reply itself, which is sent once, in the text.
// `watch` (watch-tool.ts) answers a program, not a model: its answer is the
// structuredContent, and the text is the same as JSON.
import type { ServerContext } from "../server-context.js";
import { askPeer, type PeerAskResult } from "./peer-turn.js";
import { peerTaskStatus, stopPeerTaskFor } from "./peer-task-tools.js";
import type { ServedToolResult, ServedToolRunner } from "./rpc-server.js";
import { watchForPeer } from "./watch-tool.js";

const text = (body: string, structured: Record<string, unknown>, isError = false): ServedToolResult =>
  ({ content: [{ type: "text", text: body }], structuredContent: structured, ...(isError ? { isError: true } : {}) });

/** The answer of `ask`, task_status or task_stop as a tool result. */
export function askToolResult(r: PeerAskResult): ServedToolResult {
  switch (r.status) {
    case "refused": return text(`Refused (${r.code}): ${r.error}`, r, true);
    case "done": {
      const { reply, ...fields } = r;
      return text(`status: done\nthread: ${r.thread}\n\n${reply || "(The turn ended with no reply text.)"}`, { ...fields, replyChars: reply.length });
    }
    case "failed": return text(`status: failed\nthread: ${r.thread}\nerror: ${r.error}`, r, true);
    case "needs_approval":
      return text(`status: needs_approval\nthread: ${r.thread}\ntask: ${r.task}\n\nThis machine's owner has to approve a step before the turn goes on. Check it later with task_status.`, r);
    case "running":
      return text(`status: running\nthread: ${r.thread}\ntask: ${r.task}\n\nThe turn is still running. Check it later with task_status.`, r);
  }
}

/** The runner the serve listener calls, over the server's context. */
export function servedTools(getCtx: () => ServerContext): ServedToolRunner {
  return async (peer, name, args, scope) => {
    switch (name) {
      case "ask": return askToolResult(await askPeer(getCtx(), peer, args, scope));
      case "task_status": return askToolResult(await peerTaskStatus(peer, args));
      case "task_stop": return askToolResult(await stopPeerTaskFor(peer, args));
      case "watch": {
        const seen = await watchForPeer(getCtx(), peer, args, scope);
        return "status" in seen ? askToolResult(seen) : text(JSON.stringify(seen), { ...seen });
      }
    }
  };
}
