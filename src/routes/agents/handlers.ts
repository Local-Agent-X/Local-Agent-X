import type { RouteHandler } from "../../server-context.js";
import { handleAgentHistoryRoutes } from "./history.js";
import { handleAgentTemplateRoutes } from "./templates.js";
import { handleRosterRoutes } from "./rosters.js";
import { handleInfraRoutes } from "./infra.js";
import { handleProjectRoutes } from "./projects.js";
import { handleProjectFileRoutes } from "./project-files.js";
import { handleProjectPageRoutes } from "./project-page.js";
import { handleChatStatusRoutes } from "./chats.js";
import { handleWorkClaimRoutes } from "./work-claims.js";
import { handleCollabRoutes } from "./collab.js";
import { handleAgentOrderRoute, handlePersonalAgentRoutes } from "./personal.js";
import { handlePersonalAgentBrowserRoutes } from "./personal-browser.js";
import { handlePersonalAgentNotesRoutes } from "./personal-notes.js";
import { handlePersonalAgentAvatarRoutes } from "./personal-avatar.js";
import { handleJobTriggerRoutes } from "./job-triggers.js";
import { handleRoomRoutes } from "./rooms.js";
import { handleAgentInboxRoutes } from "./agent-inbox.js";
import { handleRoleFromAgentRoute } from "./role-from-agent.js";

const SUB_HANDLERS: RouteHandler[] = [
  // Before the personal-agent routes, whose /api/personal-agents/<id>/… it shares.
  handleJobTriggerRoutes,
  handlePersonalAgentBrowserRoutes,
  handlePersonalAgentNotesRoutes,
  handleAgentInboxRoutes,
  handleAgentOrderRoute,
  handleRoleFromAgentRoute,
  handlePersonalAgentAvatarRoutes,
  handlePersonalAgentRoutes,
  handleRoomRoutes,
  handleAgentHistoryRoutes,
  handleAgentTemplateRoutes,
  handleRosterRoutes,
  handleInfraRoutes,
  handleProjectRoutes,
  handleProjectFileRoutes,
  handleProjectPageRoutes,
  handleChatStatusRoutes,
  handleWorkClaimRoutes,
  handleCollabRoutes,
];

export const handleAgentRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  for (const h of SUB_HANDLERS) {
    if (await h(method, url, req, res, ctx, role)) return true;
  }
  return false;
};
