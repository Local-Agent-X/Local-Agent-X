import { readFileSync, existsSync } from "node:fs";
import { withProfileWrite } from "../profile-write-queue.js";
import { join } from "node:path";
import type { MemoryIndex } from "../../memory/index.js";
import { ownersRuleIn, PERSONALITY_FILES, setUserScalarField } from "../personality.js";
import { settleProfile } from "../personality-confirmed.js";
import { settledRulesNote } from "../settled-rules.js";
import { ownersRuleOver } from "../profile-sources.js";
import { ownerJudgedNote } from "../owner-judged.js";
import {
  writeMemorySafely,
  appendAgentLogEntry,
  MemoryWriteBlocked,
  MAX_PROFILE_CHARS,
} from "../write-safely.js";
import { createInternalMemoryContext, newestMessageOf, profileFieldTarget, promotionContextFromToolArgs } from "../promotion-gate.js";
import { withoutEvidence } from "../evidence-args.js";
import { OWNER_QUOTE_PARAM } from "../owner-quote.js";
import { sessionIdOf, withoutInternalArgs } from "../../tool-execution/internal-args.js";

export function createSaveTools(memory: MemoryIndex) {
  return [
    {
      name: "memory_save",
      compactDescription: "Append a line to today's daily conversation log — transient session context only. For durable facts (preferences, environment, project knowledge) call `remember` instead.",
      description:
        "Append a line to today's daily conversation log. Use for transient session context that should be recoverable but isn't a durable fact. " +
        "For durable facts (preferences, environment, project knowledge), call `remember` instead — it stores in the indexed fact DB " +
        "that gets injected into future sessions.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "The line to append to today's daily log" },
          quote: OWNER_QUOTE_PARAM,
        },
        required: ["content"],
      },
      async execute(args: Record<string, unknown>) {
        const rawContent = String(args.content || "");
        const sessionId = sessionIdOf(args);

        // Misfired-durable-fact guard. memory_save only writes a TRANSIENT
        // daily-log line and only accepts `content` and its `quote`; the
        // dispatcher's own `_` keys ride on every call. A worker that passes
        // stray args (key/value/title/name/fact/...) meant to call `remember`
        // (the indexed Facts DB). Don't silently append a mangled line and
        // report success — redirect with a non-terminal hint so the model
        // retries against the right tool. Nothing was saved, so it is an error:
        // reported as a success, the model told the user nothing.
        const strayKeys = Object.keys(withoutEvidence("memory_save", withoutInternalArgs(args))).filter((k) => k !== "content");
        if (strayKeys.length > 0) {
          return {
            content:
              `Unexpected argument(s): ${strayKeys.join(", ")}. \`memory_save\` only takes \`content\` (and its \`quote\`) and writes a TRANSIENT daily-log line — nothing else. ` +
              `Durable facts (preferences, environment, project knowledge, names) must go to \`remember\`, which stores ONE compact statement per call in the indexed Facts DB that future sessions see. ` +
              `The write was NOT applied — retry now with \`remember\` for a durable fact (e.g. \`remember({ content: "..." })\`), or \`memory_save\` with a single \`content\` string for transient session context. ` +
              `Don't claim "saved!" — nothing persisted.`,
            isError: true,
          };
        }

        if (!rawContent.trim()) {
          return { content: "Nothing to save.", isError: true };
        }

        try {
          const target = "memory:daily-log";
          const written = appendAgentLogEntry({
            memory,
            source: "tool",
            content: rawContent,
            sessionId,
            promotion: promotionContextFromToolArgs(args, {
              content: rawContent,
              source: "model-tool:memory_save",
              target,
              sessionId: sessionId || "default",
            }),
          });
          if (!written) return { content: "Nothing to save.", isError: true };
          return {
            content: `Saved to daily log (${new Date().toISOString().split("T")[0]})`,
          };
        } catch (e) {
          if (e instanceof MemoryWriteBlocked) {
            return { content: `BLOCKED: ${e.reason}`, isError: true };
          }
          throw e;
        }
      },
    },

    {
      name: "memory_set_user_field",
      compactDescription: "Set one USER.md field (Name, Location, Role, Pronouns) when the user states or corrects it; profile='identity' sets your own Name.",
      description:
        "Surgically set ONE scalar field in USER.md (Name, Location, Job/Role, Communication style, Interests, Pronouns). " +
        "Use this WHENEVER the user states a personal scalar fact — 'my name is X', 'I'm a Y', 'call me Z', 'I prefer pronouns A/B' — " +
        "or corrects one ('stop calling me X': set Name back to what they go by). " +
        "Only what the user means about themselves: a name in a quote, a translation, a language test or an example is not theirs. " +
        "With profile='identity' it sets YOUR OWN field in IDENTITY.md instead: your Name when the user renames you ('call yourself X', " +
        "'your name is Y'), Emoji, Tagline. A name is changed only here, on purpose: the background pass never replaces one. " +
        "Always prefer this over memory_update_profile for scalar facts: it patches the canonical line in the 'About Me' block, " +
        "creates the field if missing, and overwrites any prior value. No action/heading guesswork that can corrupt the file.",
      parameters: {
        type: "object",
        properties: {
          field: {
            type: "string",
            description: "Canonical field name (Name, Location, Job, Role, Pronouns, Interests, Communication style, etc.). Matched case-insensitively against existing bullets; created in the 'About Me' block if absent.",
          },
          value: {
            type: "string",
            description: "The new value. Empty string clears the field.",
          },
          profile: {
            type: "string",
            enum: ["user", "identity"],
            description: "'identity': yours.",
          },
          quote: OWNER_QUOTE_PARAM,
        },
        required: ["field", "value"],
      },
      async execute(args: Record<string, unknown>) {
        const field = String(args.field || "").trim();
        const value = String(args.value || "").trim();
        if (!field) {
          return { content: "field is required", isError: true };
        }
        const fileName = args.profile === "identity" ? "IDENTITY.md" : "USER.md";
        const filePath = join(memory["memoryDir"], fileName);
        return withProfileWrite(memory["memoryDir"], async () => {
          const existing = existsSync(filePath) ? readFileSync(filePath, "utf-8") : "";
          const updated = setUserScalarField(existing, field, value, args.profile === "identity" ? "identity" : "user");
          // Funnel through the same dedupe + safety gate every other write uses.
          const { content: safe, settled } = await settleProfile(updated, ownersRuleOver({ target: filePath, before: existing }));
          try {
            const target = profileFieldTarget(args);
            writeMemorySafely({
              content: safe,
              source: "tool",
              target: filePath,
              mode: "overwrite",
              promotion: promotionContextFromToolArgs(args, {
                content: `${field}: ${value}`,
                source: "model-tool:memory_set_user_field",
                target,
                sessionId: sessionIdOf(args) ?? "default",
              }),
            });
          } catch (e) {
            if (e instanceof MemoryWriteBlocked) {
              return { content: `BLOCKED: ${e.reason}`, isError: true };
            }
            throw e;
          }
          memory.markDirty();
          return { content: `${fileName}: ${field} = ${value || "(cleared)"}${settledRulesNote(settled, "")}` };
        });
      },
    },

    {
      name: "memory_update_profile",
      compactDescription: "Edit a narrative profile file: 'user' (USER.md), 'heart' (HEART.md) or 'identity' (IDENTITY.md). NOT for scalar fields (memory_set_user_field) or single facts (remember). Prefer action='replace_section'.",
      description:
        "Edit a narrative profile file — multi-paragraph user background, agent personality, or agent identity. " +
        "Files: 'user' (USER.md — preferences, workflow, communication style — bounded ~2000 chars), " +
        "'heart' (HEART.md — your personality), 'identity' (IDENTITY.md — your name/vibe). " +
        "**Do NOT use this for scalar identity fields** (Name, Location, Job/Role, Pronouns, Communication style). " +
        "For those, use memory_set_user_field — it patches the canonical bullet directly with no action/heading guesswork. " +
        "**Do NOT use this for individual durable facts** (preferences, environment, project conventions, names). " +
        "For those, use `remember` — it stores in the indexed Facts DB which is properly queryable and updatable. " +
        "This tool is reserved for narrative profile content that doesn't fit single-sentence facts. " +
        "Prefer action='replace_section' over 'append'.",
      parameters: {
        type: "object",
        properties: {
          file: {
            type: "string",
            enum: ["user", "heart", "identity"],
            description: "Which profile file to update",
          },
          action: {
            type: "string",
            enum: ["replace_section", "append", "full_replace"],
            description:
              "'replace_section' to find and replace a section by heading, 'append' to add at the end, 'full_replace' to overwrite the entire file",
          },
          section_heading: {
            type: "string",
            description:
              "For replace_section: the ## heading to find (e.g. 'Family & People')",
          },
          content: {
            type: "string",
            description: "The new content to write",
          },
          quote: OWNER_QUOTE_PARAM,
        },
        required: ["file", "action", "content"],
      },
      async execute(args: Record<string, unknown>) {
        const fileKey = String(args.file || "") as keyof typeof PERSONALITY_FILES;
        const action = String(args.action || "append");
        const newContent = String(args.content || "");

        if (!newContent.trim()) {
          return { content: "Nothing to write.", isError: true };
        }

        const filename = PERSONALITY_FILES[fileKey];
        if (!filename) {
          return {
            content: `Unknown file: ${fileKey}. Use: user, heart, or identity (MIND.md is retired — use 'remember' for facts).`,
            isError: true,
          };
        }

        const filePath = join(memory["memoryDir"], filename);
        return withProfileWrite(memory["memoryDir"], async () => {
          const existing = existsSync(filePath)
            ? readFileSync(filePath, "utf-8")
            : "";

          let updated: string;

          if (action === "full_replace") {
            // Safety: require minimum content length to prevent accidental wipe
            if (newContent.trim().length < 20) {
              return {
                content:
                  "full_replace requires at least 20 characters of content to prevent accidental wipe.",
                isError: true,
              };
            }
            // Backup the existing file before full replace. Existing content was
            // already gated on its way in, but treat .bak like every other
            // memory write so the funnel has no exceptions.
            if (existing.trim()) {
              const backupPath = filePath + ".bak";
              try {
                writeMemorySafely({
                  content: existing,
                  source: "tool",
                  target: backupPath,
                  mode: "overwrite",
                  promotion: createInternalMemoryContext(existing, backupPath, "profile-backup"),
                });
              } catch {}
            }
            updated = newContent;
          } else if (action === "append") {
            updated = existing + "\n\n" + newContent;
          } else if (action === "replace_section") {
            const heading = String(args.section_heading || "");
            if (!heading) {
              return {
                content: "section_heading required for replace_section",
                isError: true,
              };
            }

            // Find section by heading and replace it
            const headingPattern = new RegExp(
              `(^|\\n)(##?\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*)([\\s\\S]*?)(?=\\n##?\\s|$)`,
              "i"
            );

            const match = existing.match(headingPattern);
            if (match) {
              updated = existing.replace(
                headingPattern,
                `$1$2\n${newContent}`
              );
            } else {
              // Section not found — append as new section
              updated = existing + `\n\n## ${heading}\n${newContent}`;
            }
          } else {
            return { content: `Unknown action: ${action}`, isError: true };
          }

          // Char-limit enforcement on USER.md. Bounded narrative files force
          // the model to consolidate instead of append-forever. 'heart' and
          // 'identity' are user-author content with no limit — they're not
          // append targets.
          const PROFILE_CHAR_LIMITS: Record<string, number> = {
            "USER.md": MAX_PROFILE_CHARS,
          };
          const limit = PROFILE_CHAR_LIMITS[filename];
          if (limit !== undefined && updated.length > limit) {
            // NOT an error — return as `isError: false` so the model treats
            // it as a retry hint rather than a terminal failure. Live testing
            // showed Codex giving up after one over-limit response when this
            // returned isError:true; treating it as guidance produces the
            // intended retry behavior.
            const sectionHeadings = Array.from(existing.matchAll(/^##?\s+([^\n]+)/gm))
              .map(m => m[1].trim())
              .slice(0, 12);
            return {
              content:
                `${filename} is full: this write would be ${updated.length} chars (cap ${limit}). The write was NOT applied. RETRY in this same turn — pick ONE of:\n` +
                `  (a) call again with action='replace_section' and section_heading set to a stale/redundant section. Existing sections in ${filename}: ${sectionHeadings.join(" | ")}\n` +
                `  (b) call again with action='full_replace' after reading the file — keep only what's still relevant; aim for ~${Math.round(limit * 0.7)} chars to leave growth room\n` +
                `  (c) if this content is an individual durable fact, call \`remember\` instead (Facts DB has no per-file cap)\n` +
                `Don't drop the write. Don't claim "saved!" — the user will think it persisted when it didn't. Pick one of the three retries above and execute it now.`,
              isError: true,
            };
          }

          // Profile-file safety net: collapse any duplicate top-level blocks
          // before persisting. Tool description steers the model toward
          // replace_section, but bad calls (`append` of a fresh "# About Me"
          // when one exists) used to corrupt the file permanently. This
          // catches that at the funnel.
          const promotion = promotionContextFromToolArgs(args, {
            content: newContent,
            source: "model-tool:memory_update_profile",
            target: `memory:profile:${fileKey}`,
            sessionId: sessionIdOf(args) ?? "default",
          });
          const { content: settled, settled: rules } = await settleProfile(updated, await ownersRuleIn(updated, { target: filePath, before: existing, promotion }));
          updated = settled;

          try {
            writeMemorySafely({
              content: updated,
              source: "tool",
              target: filePath,
              mode: "overwrite",
              promotion,
            });
          } catch (e) {
            if (e instanceof MemoryWriteBlocked) {
              return { content: `BLOCKED: ${e.reason}`, isError: true };
            }
            throw e;
          }
          memory.markDirty();

          return {
            content: `Updated ${filename} (${action}${action === "replace_section" ? `: ${args.section_heading}` : ""}, now ${updated.length}${limit ? `/${limit}` : ""} chars)${settledRulesNote(rules, newContent)}${ownerJudgedNote(newestMessageOf(promotion))}`,
          };
        });
      },
    },
  ];
}
