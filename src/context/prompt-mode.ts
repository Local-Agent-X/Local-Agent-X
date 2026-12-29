/**
 * Which parts of the base prompt (config/system-prompt.md, one part per `## `
 * heading) each chat mode carries (session/mode.ts).
 *
 * A code session works in one project folder. Measured on recorded local
 * turns (2026-10-23), the full prompt was ~25k tokens before the conversation
 * started, mostly parts a coding task never reads: steering the app itself,
 * the browser, in-app pages, memory recall, personality, self-modification.
 * Code mode leaves those out and replaces the general "How to work" with the
 * coding one ("Code mode — how to work"), which chat mode never carries.
 * Nothing becomes unreachable: the tools behind the dropped parts stay
 * loadable through tool_search, and every behavioural rule must keep a
 * delivered channel in code mode (rule-coverage.test.ts has a code profile).
 *
 * Keyed by the part's slug (config-loader.ts classifySystemPromptPart).
 */
import type { ChatMode } from "../session/mode.js";
import { basePartSlug, basePromptSections } from "../config-loader.js";
import type { PromptPriority } from "./system-prompt-builder.js";
import type { ToolTag } from "../tool-policy/tool-tags.js";

/** The coding "How to work": in code mode only. */
export const CODE_MODE_PART = "code-mode";

/**
 * A code session's part on handing work to workers, one of two. With the
 * worker tools among its tools (prepare-request/code-session-workers.ts) it
 * carries the part that says how to split a build and hand the parts out.
 * Without them (a local model, whose workers run one at a time, or an
 * in-editor chat) it carries the short part, which keeps the work in the
 * session. One text for both told a lead with idle workers to do the work
 * itself: on the same game brief a Grok lead read it and wrote every file
 * alone, its notes giving that line's reason (2026-12-22).
 */
export const HANDING_OUT_PART = "handing-work-out-in-code-mode";
export const DELEGATING_PART = "delegating-in-code-mode";

/**
 * Parts a code session leaves out, each with the line that stays in their
 * place (the "One step away" part below). A shorter prompt must not make a
 * capability unknown: a code session asked to "put the app in light mode"
 * carried no word of the app it runs inside, read "the app" as its project
 * (already light), and spent a minute in the browser instead of one `setting`
 * call (2026-11-22). `null` is a part another one replaces: the coding "How
 * to work"; `delegation` (~1.75k tokens), whose short form is a code session's
 * own delegating part (HANDING_OUT_PART or DELEGATING_PART; measured against
 * Hermes on the same model, 2026-10-24); `personality`, which is tone, not a
 * capability.
 */
const LEFT_OUT_OF_CODE_MODE: Readonly<Record<string, string | null>> = {
  "how-to-control-your-own-app":
    "**Local Agent X itself.** You run inside it. Its theme, model, provider and other settings change with one `setting` call " +
    "(`setting({field: \"?\", value: \"\"})` lists the fields). When \"the app\" could mean this project or Local Agent X and the " +
    "project already does what is asked, it means Local Agent X; when it is still unclear, ask which.",
  "how-to-work": null,
  "browser": "**The web.** `browser` opens, reads and clicks through pages; `web_search` and `web_fetch` look things up.",
  "apps-pages": "**Pages and apps in Local Agent X.** `app_design_brief`, `build_app` (then `app_check`) and `start_app_build` make a page or app the user opens inside the app; `open_mockup_editor` lets them edit a mockup of it by hand first.",
  "memory": "**What you know about the user.** `memory_search` recalls their preferences and past work; `remember` keeps a new one.",
  "personality": null,
  "self-modification": "**Your own behavior** (`config/`). Only `self_edit` changes it, in developer mode; otherwise tell the user the change you would make.",
  "self-repair-and-self-extension":
    "**Extending what you can do.** `connector_create` connects an outside API, `self_edit` changes Local Agent X's own source (developer mode).",
  "delegation": null,
};

/** The part a code session carries in place of the ones it leaves out. */
export const ONE_STEP_AWAY_PART = "one-step-away";

/** What a code session can still do beyond its loaded tools, one `tool_search` away. */
export function oneStepAwayText(): string {
  const lines = Object.values(LEFT_OUT_OF_CODE_MODE).filter((line): line is string => line !== null);
  return (
    "## One step away\n" +
    "A code session loads the coding tools only. Everything Local Agent X can do in a chat is still yours here: " +
    "load the tool with `tool_search` (by name or by what you need) and use it. A request that is not about this " +
    "project is still yours to do; never work around a tool you have not loaded.\n" +
    lines.map((line) => `- ${line}`).join("\n") +
    "\n\n"
  );
}

/**
 * In a code session the coding rules are the job, so they are the last parts a
 * small window gives up. Their own classes put them first: "Coding discipline"
 * is `tuning` (shed before anything else) and the coding "How to work" is
 * `navigation`, so a constrained local window dropped the coding rules and
 * kept recalled personal facts. As `facts` with no rank in the shed order
 * (prompt-degradation.ts) they go after every recalled block.
 */
const SHED_LAST_IN_CODE_MODE: ReadonlySet<string> = new Set([CODE_MODE_PART, "coding-discipline"]);

/** The budget class a session in `mode` sheds this part under. */
export function promptPriorityInMode(slug: string, mode: ChatMode, own: PromptPriority | undefined): PromptPriority | undefined {
  return mode === "code" && SHED_LAST_IN_CODE_MODE.has(slug) ? "facts" : own;
}

/** Does a session in `mode` carry the base-prompt part with this slug?
 *  `workersAtHand` picks which of a code session's two delegating parts. */
export function promptPartInMode(slug: string, mode: ChatMode, workersAtHand = false): boolean {
  if (slug === HANDING_OUT_PART) return mode === "code" && workersAtHand;
  if (slug === DELEGATING_PART) return mode === "code" && !workersAtHand;
  if (mode === "code") return !Object.hasOwn(LEFT_OUT_OF_CODE_MODE, slug);
  return slug !== CODE_MODE_PART;
}

/**
 * A personal agent's chat (agents/personal.ts) holds a fixed, small set of
 * tools, and a part that teaches a capability it does not hold is prompt it
 * pays for on every call and cannot act on. Measured on the owner's machine
 * (2026-11-29), such a chat carried the whole ~31k-token base prompt, the same
 * as the main chat, for 17 tools.
 *
 * Each entry is a part and the tool tags it is about: kept when the agent holds
 * a tool with one of them, left out otherwise. `null` is a part no personal
 * agent can act on: steering LAX's own settings and changing its own source
 * belong to the main chat. Every other part (how to work, core rules, the
 * browser, memory, personality, workspace and security) stays. The App Map
 * follows "apps-pages" (system-prompt-builder.ts).
 */
const AGENT_PART_NEEDS: Readonly<Record<string, readonly ToolTag[] | null>> = {
  "how-to-control-your-own-app": null,
  "coding-discipline": ["file-write", "file-edit", "shell"],
  "delegation": ["delegation"],
  "apps-pages": ["app-build"],
  "self-modification": null,
  "self-repair-and-self-extension": null,
};

/** Does a personal agent's chat, holding the tags `holds` answers for, carry this part? */
export function promptPartForAgent(slug: string, holds: (tag: ToolTag) => boolean): boolean {
  if (!Object.hasOwn(AGENT_PART_NEEDS, slug)) return true;
  const needs = AGENT_PART_NEEDS[slug];
  return needs !== null && needs.some(holds);
}

/** The base-prompt text a session in `mode` carries, parts in file order, then
 *  a code session's "One step away". */
export function basePromptForMode(prompt: string, mode: ChatMode, workersAtHand = false): string {
  const parts = basePromptSections(prompt)
    .filter((part) => promptPartInMode(basePartSlug(part.id), mode, workersAtHand))
    .map((part) => part.build() as string)
    .join("");
  return mode === "code" ? parts + oneStepAwayText() : parts;
}
