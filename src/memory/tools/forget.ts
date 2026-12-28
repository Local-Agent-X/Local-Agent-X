import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIndex } from "../../memory/index.js";
import { atomicWriteFileSync, displayContent } from "../utils.js";
import { PERSONALITY_FILES } from "../personality.js";
import { andList } from "../../tool-execution/approval-card-text.js";
import { coerceArgs, repairMarkerKeys } from "../../tool-execution/arg-repair.js";
import { toolCallIdOf, unattendedCall } from "../../tool-execution/internal-args.js";

// ── Deep-forget helpers (redact from profile files + daily logs) ──

/** One file with `term` scrubbed out: the text it would hold, and the lines
 *  that takes out whole or only cuts the term from. */
interface FileScrub { file: string; path: string; text: string; dropped: string[]; cut: string[] }

/** What scrubbing `term` does to the active personality files (USER.md,
 *  HEART.md, IDENTITY.md). MIND.md is retired and not included. */
function scrubProfileFiles(memDir: string, term: string): FileScrub[] {
  const termLower = term.toLowerCase();
  const termRe = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const scrubs: FileScrub[] = [];

  for (const [, filename] of Object.entries(PERSONALITY_FILES)) {
    const filePath = join(memDir, filename);
    if (!existsSync(filePath)) continue;
    const original = readFileSync(filePath, "utf-8");
    if (!original.toLowerCase().includes(termLower)) continue;

    // Line-by-line: remove lines that are PRIMARILY about the term,
    // redact the term from lines that mention it alongside other things.
    const lines = original.split("\n");
    const newLines: string[] = [];
    const dropped: string[] = [];
    const cut: string[] = [];
    for (const line of lines) {
      if (!line.toLowerCase().includes(termLower)) {
        newLines.push(line);
        continue;
      }
      // If the line is a bullet/list item and >50% of non-filler content is the term, drop it
      const stripped = line.replace(/^[\s\-*#>]+/, "").trim();
      if (stripped.toLowerCase() === termLower || stripped.toLowerCase().startsWith(termLower + " ") && stripped.length < term.length + 20) {
        dropped.push(line);
        continue; // drop entire line — it's primarily about the term
      }
      // Otherwise redact the term inline (e.g., "kids (PJM, MJM, RileyM)" → "kids (PJM, MJM)")
      let redacted = line.replace(termRe, "").replace(/,\s*,/g, ",").replace(/,\s*\)/g, ")").replace(/\(\s*,/g, "(").replace(/\s{2,}/g, " ").trim();
      if (redacted) newLines.push(redacted);
      (redacted ? cut : dropped).push(line);
    }
    const text = newLines.join("\n");
    if (text !== original) scrubs.push({ file: filename, path: filePath, text, dropped, cut });
  }
  return scrubs;
}

const LOG_DAYS = 7;

/** What scrubbing `term` does to today's daily log + recent logs. */
function scrubDailyLogs(memDir: string, term: string, daysBack = LOG_DAYS): FileScrub[] {
  const termRe = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const scrubs: FileScrub[] = [];

  const files: string[] = [];
  try {
    for (const f of readdirSync(memDir)) {
      if (/^\d{4}-\d{2}-\d{2}\.md$/.test(f)) files.push(f);
    }
  } catch { return []; }

  // Only process recent logs (default last 7 days)
  const cutoff = Date.now() - daysBack * 86_400_000;
  for (const f of files) {
    const dateStr = f.replace(".md", "");
    if (new Date(dateStr).getTime() < cutoff) continue;

    const filePath = join(memDir, f);
    const content = readFileSync(filePath, "utf-8");
    if (!content.toLowerCase().includes(term.toLowerCase())) continue;

    const cut: string[] = [];
    const newLines = content.split("\n").map(line => {
      if (!line.toLowerCase().includes(term.toLowerCase())) return line;
      cut.push(line);
      return line.replace(termRe, "[REDACTED]");
    });
    scrubs.push({ file: f, path: filePath, text: newLines.join("\n"), dropped: [], cut });
  }
  return scrubs;
}

// ── What the approval card says would go ──

const CARD_ITEMS = 5;
const CARD_ITEM_CHARS = 100;

/** Stored or model-written text as a card shows it: one line, clipped, in
 *  quotes it cannot close, without characters that render as nothing. */
export function cardQuote(text: string): string {
  const flat = [...text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/[\s\p{Cc}\u2800]+/gu, " ").replace(/"/g, "'").trim()];
  if (flat.length === 0) return "(text with no visible characters)";
  return `"${flat.length > CARD_ITEM_CHARS ? `${flat.slice(0, CARD_ITEM_CHARS - 1).join("")}…` : flat.join("")}"`;
}

/** The first few items quoted, and how many more there are. */
export function cardItems(items: readonly string[]): string {
  return cardList(items, cardQuote);
}

function cardList<T>(items: readonly T[], show: (item: T) => string): string {
  const shown = items.slice(0, CARD_ITEMS).map(show);
  if (items.length > CARD_ITEMS) shown.push(`${items.length - CARD_ITEMS} more`);
  return andList(shown);
}

export const cardCount = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The arguments the tool will run with: argument validation repairs them
 *  after the card's line is built (`confirm: "true"` runs as true). */
export function argsAsRun(args: Record<string, unknown>, schema: Parameters<typeof coerceArgs>[1]): Record<string, unknown> {
  return coerceArgs(repairMarkerKeys(args, schema).coerced, schema).coerced;
}

/** What a call's card listed, carried on the call's own arguments: no other
 *  call can read it, a model cannot write it, and it goes when the call does.
 *  Enumerable, so it survives the copies made of the arguments. */
const CARD_LIST = Symbol("what the card listed");

export function keepCardList(args: Record<string, unknown>, list: unknown): void {
  // An unattended run shows no card.
  if (!unattendedCall(args)) (args as Record<symbol, unknown>)[CARD_LIST] = list;
}

export function cardListOf<T>(args: Record<string, unknown>): T | undefined {
  return (args as Record<symbol, unknown>)[CARD_LIST] as T | undefined;
}

/**
 * Why a confirmed delete must not run on the yes it was given, or null. A yes
 * covers what the card listed: more than that now, or a dispatched call whose
 * list is missing (memory could not be read for the card), deletes
 * nothing.
 */
export function cardRefusal(args: Record<string, unknown>, exceeds: boolean): { content: string; isError: true } | null {
  const unlisted = cardListOf(args) === undefined && toolCallIdOf(args) !== undefined && !unattendedCall(args);
  if (!exceeds && !unlisted) return null;
  const why = unlisted
    ? "what this would delete could not be listed for the user."
    : "memory changed while the user was being asked, and this would now delete more than their card listed.";
  return { content: `Nothing was deleted: ${why} Make the same call again with confirm: true so they are asked about the current list.`, isError: true };
}

/** How many matches a forget by search takes. */
const SEARCH_HITS = 20;

interface ForgetTarget { fact?: string; query?: string; conversationId?: string; path?: string }

function forgetTarget(args: Record<string, unknown>): ForgetTarget {
  return {
    fact: args.fact ? String(args.fact) : undefined,
    query: args.query ? String(args.query) : undefined,
    conversationId: args.conversation_id ? String(args.conversation_id) : undefined,
    path: args.path ? String(args.path) : undefined,
  };
}

/** The term a confirmed forget also takes out of the profile and daily logs. */
function scrubTerm({ fact, query }: ForgetTarget): string | null {
  const term = fact || query || "";
  return term.length >= 2 ? term : null;
}

interface ForgetPlan {
  facts: ReturnType<MemoryIndex["findFacts"]>;
  /** Facts that hold the words only in their quote of the user: they stay, without it. */
  quoting: ReturnType<MemoryIndex["findFactsQuoting"]>;
  conversationChunks: number;
  /** The conversation has an import-log entry, which goes with it. */
  importLogged: boolean;
  pathChunks: number;
  profile: FileScrub[];
  logs: FileScrub[];
}

/** What a forget of `target` takes from the store as it is now. The preview,
 *  the card and the delete all read this. A search is not in it: it is async,
 *  and the card's line is built synchronously. */
function planForget(memory: MemoryIndex, target: ForgetTarget): ForgetPlan {
  const { fact, conversationId, path } = target;
  const term = scrubTerm(target);
  const memDir = (memory as unknown as { memoryDir: string }).memoryDir;
  return {
    facts: fact ? memory.findFacts(fact) : [],
    quoting: fact ? memory.findFactsQuoting(fact) : [],
    conversationChunks: conversationId ? memory.countConversationChunks(conversationId) : 0,
    importLogged: conversationId ? memory.isConversationIngested(conversationId) : false,
    pathChunks: path ? memory.countChunks(path) : 0,
    profile: term ? scrubProfileFiles(memDir, term) : [],
    logs: term ? scrubDailyLogs(memDir, term) : [],
  };
}

/** Each fact and file line a plan changes, one string apiece. */
function touched(plan: ForgetPlan): string[] {
  return [
    ...plan.facts.map((f) => `fact ${f.id}\n${f.content}`),
    ...plan.quoting.map((f) => `quote ${f.id}\n${f.quote}`),
    ...[...plan.profile, ...plan.logs].flatMap((s) => [
      ...s.dropped.map((line) => `${s.file} drop\n${line}`),
      ...s.cut.map((line) => `${s.file} cut\n${line}`),
    ]),
  ];
}

/** Would `now` take something the card did not list? */
function exceedsCard(now: ForgetPlan, listed: ForgetPlan): boolean {
  const left = new Map<string, number>();
  for (const item of touched(listed)) left.set(item, (left.get(item) ?? 0) + 1);
  const unlisted = touched(now).some((item) => {
    const n = left.get(item) ?? 0;
    left.set(item, n - 1);
    return n === 0;
  });
  return unlisted
    || now.conversationChunks > listed.conversationChunks
    || (now.importLogged && !listed.importLogged)
    || now.pathChunks > listed.pathChunks;
}

/** What the scrub does to the profile files and daily logs, on the card. */
function scrubCardLines(term: string, { profile, logs }: ForgetPlan): string[] {
  const lines: string[] = [];
  const dropped = profile.filter((s) => s.dropped.length > 0);
  const cut = profile.filter((s) => s.cut.length > 0);
  const count = (scrubs: FileScrub[], of: "dropped" | "cut") => scrubs.reduce((n, s) => n + s[of].length, 0);
  if (dropped.length > 0) {
    lines.push(`Removes ${cardCount(count(dropped, "dropped"), "whole line")} from ${andList(dropped.map((s) => s.file))}: ${cardItems(dropped.flatMap((s) => s.dropped))}.`);
  }
  if (cut.length > 0) lines.push(`Cuts ${cardQuote(term)} out of ${cardCount(count(cut, "cut"), "line")} in ${andList(cut.map((s) => s.file))}.`);
  if (logs.length > 0) lines.push(`Replaces ${cardQuote(term)} with [REDACTED] in ${cardCount(count(logs, "cut"), "line")} of the last ${LOG_DAYS} days of daily logs.`);
  return lines.length > 0 ? lines : [`${cardQuote(term)} is not in your profile files or the last ${LOG_DAYS} days of daily logs.`];
}

function forgetCardLine(target: ForgetTarget, plan: ForgetPlan): string {
  const lines: string[] = [];
  if (target.fact) {
    lines.push(plan.facts.length === 0
      ? `Deletes no facts: none contain ${cardQuote(target.fact)}.`
      : `Deletes ${cardCount(plan.facts.length, "fact")}: ${cardItems(plan.facts.map(displayContent))}.`);
    if (plan.quoting.length > 0) {
      lines.push(`Keeps ${cardCount(plan.quoting.length, "other fact")} but erases your own words quoted beside `
        + `${plan.quoting.length === 1 ? "it" : "them"}: ${cardList(plan.quoting, (f) => `${cardQuote(f.quote)} beside ${cardQuote(displayContent(f))}`)}.`);
    }
  }
  if (target.query) {
    lines.push(`Deletes all memory chunks of every file and imported chat that a search for ${cardQuote(target.query)} finds (its top ${SEARCH_HITS} matches). `
      + "This card cannot list them; to see them first, decline and ask for a preview.");
  }
  if (target.conversationId) {
    lines.push(`Deletes ${cardCount(plan.conversationChunks, "memory chunk")} of conversation ${cardQuote(target.conversationId)}`
      + `${plan.importLogged ? " and the record that it was imported" : ""}.`);
  }
  if (target.path) lines.push(`Deletes ${cardCount(plan.pathChunks, "memory chunk")} under path ${cardQuote(target.path)}.`);
  if (lines.length === 0) return "Names nothing to forget; deletes nothing.";
  const term = scrubTerm(target);
  if (term) lines.push(...scrubCardLines(term, plan));
  return lines.join(" ");
}

/** A card's line, read from the store. The line is built outside the tool's
 *  own error handling, so a store that cannot be read says so on the card. */
export function cardLineOrUnread(read: () => string): string {
  try {
    return read();
  } catch {
    return "What this would delete could not be read from memory.";
  }
}

/** What the reply says of facts that stay and only lose their quote of the user. */
function quotingReport(memory: MemoryIndex, fact: string, quoting: ForgetPlan["quoting"], confirm: boolean): string[] {
  if (quoting.length === 0) return [];
  if (!confirm) {
    return [`Would keep ${quoting.length} fact(s) but erase the user's own words quoted beside them:`,
      ...quoting.slice(0, 10).map((f) => `  - ${cardQuote(f.quote)} beside ${displayContent(f).slice(0, 80)}`)];
  }
  const left = memory.findFactsQuoting(fact).length;
  return [`Erased the user's quoted words from ${quoting.length - left} of ${quoting.length} fact(s), which stay`];
}

export function createForgetTool(memory: MemoryIndex) {
  return {
    name: "memory_forget",
    description:
      "Bulk/destructive memory deletion. Use when the user asks to forget something, remove incorrect info, or delete test data. " +
      "Can delete by: search query (finds and removes matching chunks), fact content (removes specific retained facts), " +
      "conversation ID (removes all chunks from a specific imported conversation), or path pattern. " +
      "Heavier than `forget`: this HARD-deletes chunks/conversations and deep-scrubs the term from profile files + daily logs. " +
      "To simply invalidate ONE retained fact (reversible soft-delete), use `forget` instead.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query — finds matching chunks and deletes them" },
        fact: { type: "string", description: "Exact or partial fact text to remove from retained facts" },
        conversation_id: { type: "string", description: "Conversation ID to remove (from imported chats)" },
        path: { type: "string", description: "Path to delete chunks from, whole folders or file names (e.g. 'import/chatgpt/abc123', or 'import/chatgpt' for all of it)" },
        confirm: { type: "boolean", description: "Must be true to actually delete. If false or missing, shows what would be deleted." },
      },
    },
    describeCall(args: Record<string, unknown>): string {
      const run = argsAsRun(args, this.parameters);
      if (run.confirm !== true) return "Preview what forgetting this would delete";
      return cardLineOrUnread(() => {
        const target = forgetTarget(run);
        const plan = planForget(memory, target);
        keepCardList(args, plan);
        return forgetCardLine(target, plan);
      });
    },
    async execute(args: Record<string, unknown>) {
      const target = forgetTarget(args);
      const { query, fact, conversationId, path: pathPattern } = target;
      const confirm = args.confirm === true;
      const searchResults = query ? await memory.search(query, { maxResults: SEARCH_HITS, minScore: 0.3 }) : [];
      // Nothing is awaited from here on, so what is checked is what goes.
      const plan = planForget(memory, target);
      const listed = cardListOf<ForgetPlan>(args);
      const refusal = confirm ? cardRefusal(args, listed !== undefined && exceedsCard(plan, listed)) : null;
      if (refusal) return refusal;

      const results: string[] = [];

      if (fact) {
        const matching = plan.facts;
        if (!confirm) {
          results.push(`Would delete ${matching.length} fact(s):`);
          matching.slice(0, 10).forEach(f => results.push(`  - ${displayContent(f).slice(0, 80)}`));
        } else {
          const claimedIds = matching.map(m => m.id);
          const claimed = memory.forgetFacts(fact);
          const stillPresent = claimedIds.length > 0
            ? memory.findFacts(fact).filter(f => claimedIds.includes(f.id)).length
            : 0;
          const verified = claimed - stillPresent;
          if (claimed > 0 && verified === 0) {
            return {
              content: `forget failed: marked ${claimed} fact(s) for deletion, but ${stillPresent} still present in DB.`,
              isError: true,
            };
          }
          if (verified < claimed) {
            results.push(`Deleted ${verified} of ${claimed} fact(s) (verification confirmed)`);
          } else {
            results.push(`Deleted ${verified} fact(s)`);
          }
        }
        results.push(...quotingReport(memory, fact, plan.quoting, confirm));
      }

      if (query) {
        if (!confirm) {
          results.push(`Would delete ${searchResults.length} matching memory chunk(s):`);
          searchResults.slice(0, 10).forEach(r => results.push(`  - [${r.source}] ${r.snippet.slice(0, 60)}`));
        } else {
          // Exactly the paths that matched. A hit's path is a whole indexed
          // file (or import conversation); a substring delete would also
          // take `<path>.bak` and `<dir>/<path>` siblings the query never hit.
          let deleted = 0;
          for (const path of new Set(searchResults.map(r => r.path))) {
            deleted += memory.forgetChunksAtPath(path);
          }
          results.push(`Deleted ${deleted} chunk(s) matching "${query}"`);
        }
      }

      if (conversationId) {
        if (!confirm) {
          results.push(`Would delete ${plan.conversationChunks} chunk(s) from conversation ${conversationId}`);
        } else {
          const deleted = memory.forgetConversation(conversationId);
          results.push(`Deleted ${deleted} chunk(s) from conversation ${conversationId}`);
        }
      }

      if (pathPattern) {
        if (!confirm) {
          results.push(`Would delete ${plan.pathChunks} chunk(s) matching path "${pathPattern}"`);
        } else {
          const deleted = memory.forgetChunks(pathPattern);
          results.push(`Deleted ${deleted} chunk(s) matching "${pathPattern}"`);
        }
      }

      if (results.length === 0) {
        return { content: "Provide at least one of: query, fact, conversation_id, or path to specify what to forget.", isError: true };
      }

      // Deep forget: also scrub profile files + daily logs so the term
      // doesn't resurface via USER.md/HEART.md/daily log context injection.
      if (confirm) {
        const term = scrubTerm(target);
        if (term) {
          for (const scrub of [...plan.profile, ...plan.logs]) atomicWriteFileSync(scrub.path, scrub.text);
          const profilesChanged = plan.profile.length;
          const logsRedacted = plan.logs.reduce((n, s) => n + s.cut.length, 0);
          if (profilesChanged > 0) results.push(`Redacted "${term}" from ${profilesChanged} profile file(s)`);
          if (logsRedacted > 0) results.push(`Redacted ${logsRedacted} line(s) in daily logs`);
        }
      }

      if (!confirm) {
        results.push("\nTo confirm deletion, call memory_forget again with confirm: true");
      }

      return { content: results.join("\n") };
    },
  };
}
