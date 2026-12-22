/**
 * Sessions made from another session: a fork of its transcript
 * (sessions-fork.ts) and a chat a session_start offer started
 * (sessions-start.ts). Out of sessions.ts's route table, which owns reading
 * and editing a session.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";
import { handleSessionFork } from "./sessions-fork.js";
import { handleSessionStart } from "./sessions-start.js";

export async function handleSessionBranchRoutes(
  method: string, url: URL, req: IncomingMessage, res: ServerResponse, ctx: ServerContext,
): Promise<boolean> {
  if (method === "POST" && url.pathname === "/api/sessions/fork") {
    await handleSessionFork(req, res, ctx);
    return true;
  }
  if (method === "POST" && url.pathname === "/api/sessions/start") {
    await handleSessionStart(req, res, ctx);
    return true;
  }
  return false;
}
