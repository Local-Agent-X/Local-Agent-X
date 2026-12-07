/**
 * Tool Prompt Builder — generates system prompt sections from tool definitions.
 * Each tool can contribute natural-language usage instructions via a prompt() function.
 * These get injected into the system prompt to teach the LLM best practices.
 */
import { EXTERNAL_CONTENT_OPEN_ANY_RE } from "../external-content-markers.js";
import type { ToolDefinition } from "../types.js";
import { promptOf } from "../tool-registry.js";

interface ToolWithPrompt extends ToolDefinition {
  _prompt?: () => string;
  _category?: string;
}

/** Attach a prompt function to a tool definition (non-destructive) */
export function withPrompt(tool: ToolDefinition, promptFn: () => string, category?: string): ToolDefinition {
  const t = tool as ToolWithPrompt;
  t._prompt = promptFn;
  if (category) t._category = category;
  return t;
}

/** Attach each tool's usage steer, its policy row's `prompt`. */
export function applyPrompts(tools: ToolDefinition[]): ToolDefinition[] {
  for (const t of tools) {
    const text = promptOf(t.name);
    if (text) withPrompt(t, () => text);
  }
  return tools;
}

/** Collect all tool prompt() outputs into a system prompt section */
export function buildToolPromptSection(tools: ToolDefinition[]): string {
  const lines: string[] = [];
  for (const tool of tools) {
    const t = tool as ToolWithPrompt;
    if (!t._prompt) continue;
    const text = t._prompt().trim();
    if (text) lines.push(`- **${t.name}**: ${text}`);
  }
  if (lines.length === 0) return "";
  return `\n\n## Tool Best Practices\n${lines.join("\n")}\n`;
}

/** First sentence of a tool description, whitespace-collapsed and length-capped,
 *  for a one-line manifest entry. Falls back to the whole (capped) string when
 *  there's no sentence terminator. */
function firstSentence(desc: string, cap = 140): string {
  const flat = desc.trim().replace(/\s+/g, " ");
  const m = flat.match(/^(.*?[.!?])(?:\s|$)/);
  let s = m ? m[1] : flat;
  if (s.length > cap) s = s.slice(0, cap - 1).trimEnd() + "…";
  return s;
}

/**
 * A lone deferred tool's one-liner. A description that holds external content
 * (a remote MCP server's own words, wrapped by its screen) is never quoted
 * here: cut, it would open a block in the system prompt that never closes,
 * and whole, it is the server's text at every turn. Its line is this
 * client's words after the label in front of the block (`[MCP:<server>]`);
 * the model reads the description itself through tool_search.
 */
function manifestDescription(desc: string): string {
  const wrapAt = desc.search(EXTERNAL_CONTENT_OPEN_ANY_RE);
  if (wrapAt === -1) return firstSentence(desc, SOLO_SENTENCE_CAP);
  const label = desc.slice(0, wrapAt).trim().replace(/\s+/g, " ");
  return `${label ? `${label} ` : ""}a tool from a remote server — use tool_search to see it`;
}

/** Hard ceiling on manifest entries so a pathological MCP fan-out can't bloat
 *  the prompt. Overflow is disclosed to the model, not silently dropped. */
const MANIFEST_MAX = 250;

/** Minimum members before a `<prefix>_*` family collapses to a names-only line.
 *  Two is enough: once a second sibling exists the shared prefix is doing the
 *  describing (`email_*`, `sql_*`, `mission_schedule_*`), and repeating a first
 *  sentence per member buys the model nothing `tool_search` won't give it. */
const MANIFEST_GROUP_MIN = 2;

/** Description cap for a tool with NO family. A lone opaque name (`ocr`,
 *  `doctor`, `recall`, `protocol`) carries no capability signal by itself, so
 *  these keep their one-liner: that is the half of the manifest that is
 *  actually load-bearing for discovery — which is exactly why it must not also
 *  be cut in half. At 80 this truncated live directives mid-word
 *  (`youtube_analyze: …never web_fetch the watch pag…`, `start_app_build:
 *  …NOT \`build_app\`, whene…`, `bash: …else PowerS…`). Measured on the real
 *  catalog the family GROUPING does the saving; halving the cap on top of it
 *  bought ~9% more bytes and paid for them in discoverability. Held at the
 *  historical 140, which clears every first sentence in the live catalog. */
const SOLO_SENTENCE_CAP = 140;

/** Family key for a tool name: the segment before the first underscore, or ""
 *  for a single-word name (which can never group). */
function familyKey(name: string): string {
  const i = name.indexOf("_");
  return i > 0 ? name.slice(0, i) : "";
}

/**
 * Deferred-tool name manifest — companion to buildToolPromptSection().
 *
 * The per-turn API schema ships only the LOADED tools (the eager audience ∪
 * keyword ∪ literal ∪ RAG set that selectTools() resolves). Every other
 * registered tool is DEFERRED: its full schema is NOT in the request, so
 * without this block the model can't see the tool exists and either
 * fail-discovers or flatly denies the capability. That invisibility is the
 * only reason the Anthropic-strong path used to ship the entire inventory and
 * eat the cold cache-write.
 *
 * This lists the deferred tools by NAME + a one-line description so the model
 * knows the capability exists and loads the schema on demand via `tool_search`
 * (the canonical loader, always eager). It rides the system prompt inside the
 * `tool-guidance` section, which per-turn tool selection makes volatile — which
 * is exactly why `tool-guidance` sits OUTSIDE the chat lane's stable cache
 * prefix (stableSystemPrefixLength, agent-request/prepare-request/build-system-prompt.ts).
 * Its variance therefore costs nothing on the cached prefix, but it IS re-sent
 * uncached every turn, so its size is a real per-turn cost — hence the family
 * grouping below.
 *
 * What this function guarantees, exactly: the manifest is `all − loaded`. So
 * given an `all` that is the AVAILABILITY-FILTERED catalog (filterAvailableTools
 * in tool-search.ts — which is what the caller in build-system-prompt.ts
 * passes), two things hold:
 *
 *  1. NO UNAVAILABLE TOOL IS NAMED HERE. A tool withheld from the schema by its
 *     `available()` predicate must not reappear by name in the manifest, or the
 *     model is merely told to tool_search for a capability this machine doesn't
 *     have. This is the property the gate exists for and it is airtight, because
 *     the manifest is a SUBSET of `all`.
 *  2. EVERY AVAILABLE TOOL IS REACHABLE — each one is either in `loaded` (its
 *     schema shipped) or named here, so no usable tool is fully invisible.
 *
 * What is NOT guaranteed, and was previously claimed here as the invariant
 * `loaded ∪ manifested = available catalog`: that the UNION contains only
 * available tools. `loaded` is chosen upstream by selectTools()
 * (src/agent-request/prepare-request/tool-selection.ts), which re-derives its
 * result from the RAW `allAgentTools` after the gate has run — the RAG union,
 * the provider tool cap, the tool_search re-add and the product-build route all
 * select out of the unfiltered catalog. An unavailable tool can therefore land
 * in `loaded` and ship its schema. That direction is fail-OPEN (a tool that
 * cannot work is advertised and returns a clear error) and is identical to the
 * behaviour on main, which is why it is documented rather than "fixed" here:
 * narrowing at that seam would convert the riskiest tool-selection path in the
 * request pipeline from fail-open to fail-closed. This function cannot repair it
 * either — it only ever removes names, never adds them.
 *
 * Pure: `loaded` is the exact per-turn set and the manifest is its complement.
 */
export function buildDeferredToolManifest(
  all: ToolDefinition[],
  loaded: ToolDefinition[],
): string {
  const loadedNames = new Set(loaded.map((t) => t.name));
  const deferred = all.filter((t) => !loadedNames.has(t.name));
  if (deferred.length === 0) return "";

  const shown = deferred.slice(0, MANIFEST_MAX);
  const overflow = deferred.length - shown.length;

  // Group by name family, then emit families as names-only and the leftovers
  // with their capped first sentence. Every deferred tool is still NAMED exactly
  // once — grouping removes only DESCRIPTIONS that the shared prefix already
  // implies, never a name, so nothing becomes unfindable and guarantee (2) in
  // the docstring is untouched.
  //
  // Measured by `npx tsx scripts/measure-prompt-prefix.mjs --plugins` over the
  // AVAILABILITY-FILTERED catalog this function is actually called with
  // (snapshot catalog-sha256=276510d75470, 169 available / 106 deferred):
  // one described line per tool = 10,057 B; grouped = 4,988 B, all 106 names
  // intact. Grouping is the entire saving — see SOLO_SENTENCE_CAP for why the
  // ungrouped leftovers keep a full-length one-liner rather than a shorter one.
  // NB: an earlier note here quoted 10,290 → 3,978 over the RAW 176-tool
  // catalog, which is a different, larger set than the one that ships.
  const families = new Map<string, ToolDefinition[]>();
  for (const t of shown) {
    const key = familyKey(t.name);
    const bucket = families.get(key);
    if (bucket) bucket.push(t);
    else families.set(key, [t]);
  }
  const lines: string[] = [];
  const ungrouped: ToolDefinition[] = [];
  let groupedLines = 0;
  for (const [key, members] of families) {
    if (key && members.length >= MANIFEST_GROUP_MIN) {
      lines.push(`- ${key}_*: ${members.map((t) => t.name).join(", ")}`);
      groupedLines++;
    } else {
      ungrouped.push(...members);
    }
  }
  for (const t of ungrouped) {
    lines.push(`- ${t.name}: ${manifestDescription(t.description)}`);
  }
  if (overflow > 0) {
    lines.push(`- …and ${overflow} more — call \`tool_search\` with a keyword to find them.`);
  }

  return (
    `\n\n## More tools available on demand (${deferred.length})\n` +
    `These tools exist but their full schemas were NOT loaded when this list was made. To use one, ` +
    `call \`tool_search\` (describe what you need, or pass the exact name), then call the ` +
    `tool it returns; one that is already among your loaded tools is called directly. ` +
    `This list is exhaustive: never tell the user a capability is ` +
    `missing or that you lack a tool without first calling \`tool_search\`. The tools ` +
    `loaded above take precedence when they already cover the need.\n` +
    // The legend explains a line SHAPE. On a catalog where nothing collapsed
    // (few tools, or all single-word names) that shape never appears and the
    // paragraph is ~215 B of prompt describing nothing that is on screen.
    (groupedLines > 0
      ? `Entries written \`prefix_*: a, b, c\` are ONE FAMILY listed by name only — the ` +
        `names are the index. If a name might cover what you need, \`tool_search\` it and ` +
        `read the real description before concluding it doesn't.\n`
      : "") +
    lines.join("\n") +
    `\n`
  );
}
