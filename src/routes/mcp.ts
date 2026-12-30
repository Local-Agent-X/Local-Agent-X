import type { RouteHandler } from "../server-context.js";
import { jsonResponse, readBody, safeErrorMessage } from "../server-utils.js";
import { toolMessageResult } from "../tool-execution/tool-message-carry.js";
import { getLaxDir } from "../lax-data-dir.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { hiddenFrom, readsStamp } from "../tool-registry.js";

// Tools deliberately NOT exposed to the MCP bridge (= the chat supervisor
// running as claude CLI) are each row's `hiddenFrom.mcp`, with why: they block
// the supervisor's chat turn, or duplicate a canonical primitive it should use
// instead. Autopilot and scripted flows still reach them via the inline tool
// path; only the user-facing supervisor needs them hidden.
//
// As of the canonical agent design (docs/history/canonical-agent-design.md) and
// the Reverse Uno fix (2026-05-11), `agent_spawn` IS the canonical
// delegation primitive — it must be exposed via MCP so Claude picks it
// naturally.

function serializeMcpContent(results: Array<{ role: string; content: unknown }>): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];

  for (const result of results) {
    if (result.role === "tool") {
      const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content || "");
      blocks.push({ type: "text", text });
      continue;
    }

    if (result.role !== "user" || !Array.isArray(result.content)) continue;

    for (const part of result.content as Array<Record<string, unknown>>) {
      if (part.type === "text" && typeof part.text === "string") {
        blocks.push({ type: "text", text: part.text });
        continue;
      }

      if (part.type !== "image_url") continue;
      const imageUrl = part.image_url as { url?: string } | undefined;
      const match = imageUrl?.url?.match(/^data:([^;]+);base64,(.+)$/);
      if (!match) continue;
      blocks.push({
        type: "image",
        mimeType: match[1],
        data: match[2],
      });
    }
  }

  return blocks;
}

/**
 * Internal MCP endpoints — consumed by src/mcp-bridge.ts subprocess,
 * which Claude CLI spawns when using the MCP config we generate.
 *
 * Flow:
 *   Claude CLI --mcp-config lax.json
 *     └─ spawns: node src/mcp-bridge.js
 *           └─ HTTP POST /api/mcp/tools   (list)
 *           └─ HTTP POST /api/mcp/call    (execute)
 *                 └─ runs in main LAX process with run rules + policy + approval
 */
export const handleMcpRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/mcp/tools") {
    const tools = ctx.allAgentTools
      .filter(t => !hiddenFrom(t.name, "mcp"))
      .map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.parameters,
      }));
    json(200, { tools });
    return true;
  }

  if (method === "POST" && url.pathname === "/api/mcp/call") {
    try {
      const body = JSON.parse(await readBody(req)) as { name: string; arguments?: Record<string, unknown>; sessionId?: string };
      if (!body.name) { json(400, { error: "name required" }); return true; }
      const hidden = hiddenFrom(body.name, "mcp");
      if (hidden) {
        json(403, { error: `tool '${body.name}' is not available via MCP: ${hidden}` });
        return true;
      }

      const tool = ctx.allAgentTools.find(t => t.name === body.name);
      if (!tool) { json(404, { error: `tool '${body.name}' not found` }); return true; }

      const args = body.arguments || {};
      const sessionId = body.sessionId || "mcp-bridge";

      // Autopilot worktree binding — the round-agent process binds the
      // worktree to its OWN local SecurityLayer, but tool execution
      // happens HERE on the server using ctx.security (rooted at
      // LAX_REPO_ROOT). Without this lookup, every bash inside the
      // worktree fails with "path not allowed", trips the circuit
      // breaker after 4 fails, and the round dies without committing.
      // Idempotent — addAllowedPath uses a Set; repeated calls no-op.
      try {
        const { getAutopilotWorktree } = await import("../autopilot/registry.js");
        const wt = getAutopilotWorktree(sessionId);
        if (wt) ctx.security.addAllowedPath(wt, sessionId);
      } catch { /* registry optional */ }

      // Run through the same path as other agent tool calls: security, policy,
      // RBAC, run rules all apply. Caller role is operator (MCP bridge is trusted —
      // only reachable on localhost, authed via LAX auth token).
      const { executeToolCalls } = await import("../tool-execution/index.js");
      const { releaseRunRules } = await import("../tool-execution/run-rules.js");
      const toolMap = new Map(ctx.allAgentTools.map(t => [t.name, t]));
      // A tool that judges its task by what the user said (self_edit's intent
      // gate) gets the running turn's own record of it. Nothing in the
      // request body can supply those words.
      const priorMessages = readsStamp(body.name, "lastTurn")
        ? (await import("../canonical-loop/index.js")).liveConversationOf(sessionId)
        : undefined;
      // Each bridge call is its own kernel run: with no run id every call from
      // every session shared the process's default scope, so one session's
      // quarantine restricted every later bridge call until restart.
      const callId = `mcp-${Date.now()}`;
      let results: Awaited<ReturnType<typeof executeToolCalls>>;
      try {
        results = await executeToolCalls(
          [{ id: callId, name: body.name, arguments: JSON.stringify(args) }],
          toolMap,
          ctx.security,
          ctx.toolPolicy,
          new ThreatEngine(getLaxDir(), sessionId), // the chat's restriction holds here too
          ctx.rbac,
          "operator",
          sessionId,
          ctx.getActiveOnEvent(sessionId), // pipe tool_start / tool_end / tool_progress to that session's SSE stream
          undefined, // signal
          priorMessages,
          callId, // runId: this call's own kernel scope
          undefined, // operationId
          "api", // trusted route origin; body.sessionId never affects privilege classification
        );
      } finally {
        releaseRunRules(callId);
      }

      const content = serializeMcpContent(results as Array<{ role: string; content: unknown }>);
      const toolMsg = results.find((m) => m.role === "tool");

      json(200, {
        content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }],
        // The envelope status rides the tool message; prose prefixes missed
        // every refusal that carried a header or a user hint.
        isError: toolMsg !== undefined && toolMessageResult(toolMsg).isError === true,
      });
    } catch (e) {
      json(500, { error: safeErrorMessage(e) });
    }
    return true;
  }

  return false;
};
