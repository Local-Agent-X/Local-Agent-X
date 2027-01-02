/**
 * The browser tool on Agent X's own interface: it may open and read it, never
 * act in it. That page is signed in as the owner (browser/auth-context.ts), so
 * a click there is the owner's Approve, or a change to what the agent may do.
 * The `computer` tool is held off the same windows by own-windows.ts. Apps and
 * files the agent made are served apart from it and are not held back.
 */
import type { ToolResult } from "../../types.js";
import { isOwnInterfacePage } from "../../browser/auth-context.js";
import { blocked } from "../result-helpers.js";
import { PAGE_ACTING_ACTIONS } from "./action-tables.js";

export function ownInterfaceBlock(action: string, pageUrl: string): ToolResult | null {
  // emulate only opens the page again, in another size.
  if (!PAGE_ACTING_ACTIONS.has(action) || action === "emulate" || !isOwnInterfacePage(pageUrl)) return null;
  return blocked("Refused: this page is Local Agent X's own interface. You can read it, but only the user clicks and types in it.", {
    layer: "browser-sensitive-page", browserStatus: "own-interface",
    recovery: "To change something in Local Agent X use your own tools (setting, or the tool for it), or ask the user.",
  });
}
