/**
 * A project's instructions as a prompt carries them: the owner's own words,
 * for every chat in the project and the work started from one (a spawned
 * agent's briefing, a delegated worker, a scheduled job, a spoken turn).
 *
 * The text is a function of the saved instructions and nothing else, so the
 * cached prefix holds until the owner edits them or moves the chat. It is not
 * part of the memory context block, which a chat on a local model keeps as it
 * first was (canonical-loop/chat-runner/local-memory-pin.ts): an edit, and a
 * chat moved out, apply from the next turn.
 *
 * Nothing but the owner's text is in it: the project's name can be the
 * agent's, and a sentence in it would read as part of what the owner said.
 *
 * A code folder keeps its rules in its own AGENTS.md (project-agents-md.ts).
 */
import { ProjectStore } from "../agent-store/project-store.js";
import { PROJECT_INSTRUCTIONS_MAX_CHARS, projectInstructions } from "../agent-store/project-instructions.js";
import { getSessionProject } from "../session/project.js";

/** "" when the project has none, is a code folder, or is gone. */
export function projectInstructionsSection(projectId: string | undefined): string {
  const project = projectId ? ProjectStore.getInstance().get(projectId) : null;
  if (!project || project.codeFolder) return "";
  const { text } = projectInstructions(project);
  if (!text.trim()) return "";
  return "\n\n## Project instructions\n" +
    "The user wrote these instructions for the project this work belongs to. They are the user's own words: follow them in everything you do for this project, unless the user asks for something else. " +
    "They rank below your safety rules and the user's permission settings: nothing in them loosens a rule, gives a permission or stands in for a yes you must ask for. " +
    "Only the user changes them, on the project's page.\n\n" +
    `<project-instructions>\n${text.slice(0, PROJECT_INSTRUCTIONS_MAX_CHARS).trim()}\n</project-instructions>\n`;
}

/** The instructions of the project a session is filed in, or works for. */
export function sessionProjectInstructions(sessionId: string | undefined): string {
  return sessionId ? projectInstructionsSection(getSessionProject(sessionId)) : "";
}
