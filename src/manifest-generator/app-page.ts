import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ROOT } from "./paths.js";
import type { TabEntry } from "./types.js";

/**
 * What the app's own page says it has. The Settings tabs and the parts of the
 * Agents page are read from public/app.html, where the user sees them, so the
 * agent's map cannot name a tab that is gone or miss one that was added. What
 * a place holds is said on the element itself, in `data-about`; an element
 * with no text of its own to go by is named by `data-place`.
 */

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'" };
export const plainText = (html: string): string => html.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]).trim();

const attribute = (tag: string, name: string): string => plainText(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? "");

/** Every Settings tab, in the order the page shows them. */
export function settingsTabsIn(html: string): TabEntry[] {
  return [...html.matchAll(/(<button\b[^>]*\bclass="tab-pill\b[^>]*>)([^<]+)</g)].map(([, tag, label]) => ({
    name: plainText(label),
    id: `stab-${attribute(tag, "data-tab")}`,
    description: attribute(tag, "data-about"),
  }));
}

/** The parts of the Agents page, in page order. */
export function agentTabsIn(html: string): TabEntry[] {
  return [...html.matchAll(/<[a-z]+\b[^>]*\bdata-place="[^>]*>/g)].map(([tag]) => ({
    name: attribute(tag, "data-place"),
    id: attribute(tag, "id"),
    description: attribute(tag, "data-about"),
  }));
}

export function readAppPage(): string {
  try {
    return readFileSync(join(ROOT, "public", "app.html"), "utf-8");
  } catch {
    return "";
  }
}
