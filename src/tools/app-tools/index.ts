/**
 * App Agent Tools — aggregator.
 *
 * The tool definitions live in src/tools/app-tools/:
 *   lifecycle.ts — create, update, list, delete, permissions
 *   runtime.ts   — read, action, query
 *   sidebar.ts   — pin, unpin, clear the chat list
 *   restore-chat.ts — bring a deleted chat back to the chat list
 *   move-chat.ts — put a chat under a project or a code folder
 *   mockup-editor-tool.ts — open a mockup for the user to edit by hand
 *   shared.ts    — actor / ok / err / port helpers
 *
 * Security model (enforced inside each tool's execute):
 * - All operations check permissions via AppRegistry.checkAccess()
 * - Input validation on all mutations
 * - Audit trail for every operation
 * - Rate limiting on state/event operations
 */

import type { ToolDefinition } from "../../types.js";
import { appCreate, appUpdate, appList, appDelete, appPermissions } from "./lifecycle.js";
import { appRead, appAction, appQuery } from "./runtime.js";
import { sidebarPin, sidebarUnpin, sidebarClear } from "./sidebar.js";
import { sidebarRestoreChat } from "./restore-chat.js";
import { sidebarMoveChat } from "./move-chat.js";
import { appDesignBrief } from "./design-gate.js";
import { projectKit } from "./project-kit-tool.js";
import { openMockupEditor } from "./mockup-editor-tool.js";

export const appTools: ToolDefinition[] = [
  appCreate,
  appUpdate,
  appRead,
  appAction,
  appQuery,
  appList,
  appDelete,
  appPermissions,
  sidebarPin,
  sidebarUnpin,
  sidebarClear,
  sidebarRestoreChat,
  sidebarMoveChat,
  appDesignBrief,
  projectKit,
  openMockupEditor,
];
