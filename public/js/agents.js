// Agents page entrypoint: the Agents hub (agents/hub.js) — the user's personal
// agents, each agent's page, the drafts waiting for the user, the roles a chat
// or mission hands work to, and every run. The side-panel modules are imported
// for their window.* openers (an inbox item opens an issue or a run there).
// The SPA router calls window.init_agents when the page is shown.

import { initHub } from './agents/hub.js';
import './agents/issues.js';
import './agents/history.js';
import './agents/templates.js';
import './agents/panel.js';

function init_agents() {
  initHub();
}
window.init_agents = init_agents;
