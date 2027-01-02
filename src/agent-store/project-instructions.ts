/**
 * A project's instructions: what the owner wrote for every chat in it, kept on
 * its record. Written from the project's page only, on this computer or a
 * paired phone (routes/agents/project-page.ts); read into prompts by
 * context/project-instructions-section.ts.
 */
import { createHash } from "node:crypto";
import type { Project, ProjectStore } from "./project-store.js";

/** In characters, about 2,000 tokens: they are sent with every turn in the project. */
export const PROJECT_INSTRUCTIONS_MAX_CHARS = 8_000;

export interface ProjectInstructions {
  text: string;
  /** What the text is, so a save made over an older one is refused, not lost. */
  version: string;
}

export type InstructionsSave =
  | { saved: true; instructions: ProjectInstructions }
  | { saved: false; code: "no_project" | "too_long" }
  | { saved: false; code: "changed"; instructions: ProjectInstructions };

/** Nothing but blank space is no instructions. */
function asKept(text: string): string {
  const plain = text.replace(/\r\n?/g, "\n");
  return plain.trim() ? plain : "";
}

export function projectInstructions(project: Pick<Project, "instructions">): ProjectInstructions {
  const text = typeof project.instructions === "string" ? project.instructions : "";
  return { text, version: createHash("sha256").update(text).digest("hex").slice(0, 16) };
}

export function saveProjectInstructions(
  store: Pick<ProjectStore, "get" | "update">,
  projectId: string,
  text: string,
  baseVersion: string,
): InstructionsSave {
  const project = store.get(projectId);
  if (!project) return { saved: false, code: "no_project" };
  const kept = asKept(text);
  if (kept.length > PROJECT_INSTRUCTIONS_MAX_CHARS) return { saved: false, code: "too_long" };
  const current = projectInstructions(project);
  // The same text again is a save whose answer was lost, whatever it was made over.
  if (kept === current.text) return { saved: true, instructions: current };
  if (baseVersion !== current.version) return { saved: false, code: "changed", instructions: current };
  store.update(projectId, { instructions: kept });
  return { saved: true, instructions: projectInstructions({ instructions: kept }) };
}
