/**
 * Shared helpers for the app-tools modules — the actor they act as, ToolResult
 * shorthand, which chat the user's words name, and the LAX/LAX port lookup repeated across every tool that
 * builds an app URL.
 */

import type { SessionMetadata } from "../../memory/session-metadata-cache.js";
import type { ToolResult } from "../../types.js";
import { selfPort } from "../../security/layer/loopback-grant.js";

// status:"ok" opts successes into the explicit [ok] header
// (renderToolResultForModel) — bare-prose successes left weaker models
// unsure the action landed, so they re-verified finished work in a loop.
export function ok(content: string): ToolResult { return { content, status: "ok" }; }
export function err(content: string): ToolResult { return { content, isError: true }; }

// Every app-tool call acts as the agent. Nothing stamps another identity, and
// a model's own `_actor` would let it claim the user's access to an app.
export const APP_TOOL_ACTOR = "agent";

export const titleOf = (chat: Pick<SessionMetadata, "title">): string => chat.title.trim() || "New chat";

/** The chats `wanted` names: by id, else by whole title, else by part of one. */
export function chatsNamed<T extends Pick<SessionMetadata, "id" | "title">>(chats: readonly T[], wanted: string): T[] {
  const w = wanted.toLowerCase();
  const byId = chats.filter((c) => c.id === wanted);
  if (byId.length > 0) return byId;
  const whole = chats.filter((c) => titleOf(c).toLowerCase() === w);
  return whole.length > 0 ? whole : chats.filter((c) => titleOf(c).toLowerCase().includes(w));
}

export function getAppPort(): number {
  return parseInt(selfPort(), 10);
}
