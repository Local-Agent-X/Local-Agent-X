import { describeApp } from "../../../app-runtime/app-description.js";
import { builtAppFolders } from "../../project-catalog.js";
import { contentWords, nameWords, splitWords } from "../../text-utils.js";

const MAX_MATCHES = 8;

/** Words that say an app was made, not which one. "Build an app that…" opens
 *  most of the requests apps are described by, so they would match every app. */
const ANY_APP = new Set([
  "app", "apps", "application", "site", "website", "page", "pages",
  "build", "building", "built", "create", "created",
]);

export interface MatchedApp {
  name: string;
  entryFile?: string;
  /** What the app is, in one line; "" when nothing says. */
  description: string;
}

/** The built apps a query is about: those with a word of it among the words of
 *  their name or of what they are. The most words matched first, then the most
 *  recently touched. */
export function findMatchingApps(query: string): MatchedApp[] {
  const wanted = [...new Set(contentWords(query))].filter((w) => !ANY_APP.has(w));
  if (wanted.length === 0) return [];
  return builtAppFolders()
    .map(({ name, dir, entryFile }) => {
      const description = describeApp(dir, name);
      const words = new Set([...nameWords(name), ...splitWords(description)]);
      return { app: { name, entryFile, description }, hits: wanted.filter((w) => words.has(w)).length };
    })
    .filter((m) => m.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, MAX_MATCHES)
    .map((m) => m.app);
}
