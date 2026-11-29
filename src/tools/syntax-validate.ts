// Edit-time syntax validation. Two jobs:
//
//  1. validateSyntax — parse a file's post-edit content and return a short
//     human error (or null). Used two ways: a non-fatal note appended to a
//     successful write, AND the signal the write-time gate rejects on.
//
//  2. checkEditSyntax — the SWE-agent ACI rule: an edit may NOT turn a
//     syntactically-CLEAN file broken. The orchestrator's build-verify gate
//     (canonical-loop) catches broken BUILDS after the fact; this catches a
//     broken EDIT before it lands, so the file on disk never gets corrupted
//     and the model gets the exact parse error pointed at its own edit.
//
// Cheap in-process parses only — no subprocess (would add 100-200ms per edit
// and kill throughput). In scope: JSON, JS/MJS/CJS, TS/TSX/MTS/CTS. HTML/CSS
// skipped — no zero-dep validator beats false-positive noise, and the model
// sees that breakage at run-time anyway.

import { createRequire } from "node:module";
import type ts from "typescript";

// The TypeScript compiler (~40 MB resident) loads with the first JS/TS file
// written or edited, not at server start (server/boot-static-imports.test.ts).
// Synchronously, because write and edit check syntax inline; it is CommonJS.
const require = createRequire(import.meta.url);
let compiler: typeof ts | null = null;
function tsc(): typeof ts {
  return (compiler ??= require("typescript") as typeof ts);
}

/** The ts ScriptKind for a checkable source file, or null for everything else
 *  (JSON is handled separately; unknown extensions are not parsed). */
function scriptKindFor(lower: string): ts.ScriptKind | null {
  if (lower.endsWith(".tsx")) return tsc().ScriptKind.TSX;
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return tsc().ScriptKind.TS;
  // JS goes through the ts parser too (not vm.Script): vm.Script rejects valid
  // ESM `import`/`export` at the top level, a false positive on most modern .js.
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return tsc().ScriptKind.JS;
  return null;
}

function formatDiags(diags: ts.Diagnostic[], lang: string): string {
  const formatted = diags.slice(0, 3).map((d) => {
    const msg = tsc().flattenDiagnosticMessageText(d.messageText, "\n");
    if (d.file && d.start != null) {
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
      return `L${line + 1}:${character + 1}: ${msg}`;
    }
    return msg;
  }).join("\n  ");
  const more = diags.length > 3 ? `\n  (+${diags.length - 3} more)` : "";
  return `${lang} syntax errors:\n  ${formatted}${more}`;
}

/** Parse the content and return a short error string, or null when it parses
 *  clean (or the file type isn't checked). Output is safe to show the model. */
export function validateSyntax(filePath: string, content: string): string | null {
  const lower = filePath.toLowerCase();

  if (lower.endsWith(".json")) {
    try {
      JSON.parse(content);
      return null;
    } catch (e) {
      return `JSON parse failed: ${(e as Error).message}`;
    }
  }

  const kind = scriptKindFor(lower);
  if (kind === null) return null;

  // ts.createSourceFile populates `parseDiagnostics` (an internal field, typed
  // loosely) — parse errors only, never type errors. Surface up to 3.
  const src = tsc().createSourceFile(filePath, content, tsc().ScriptTarget.Latest, /*setParentNodes*/ false, kind);
  const diags = (src as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics || [];
  if (diags.length === 0) return null;
  return formatDiags(diags, kind === tsc().ScriptKind.JS ? "JavaScript" : "TypeScript");
}

// Languages whose parser we trust enough to HARD-REJECT a broken edit on. JS is
// excluded on purpose: a `.js` file may embed JSX (React without a .jsx
// extension), which the JS parser flags — fine as a non-fatal note, but not
// something to block a write over. TS/TSX/JSON parsers have no such ambiguity.
const HARD_REJECT_RE = /\.(ts|tsx|mts|cts|json)$/i;

export interface EditSyntaxVerdict {
  /** True → the edit turned a clean file broken; caller must NOT write. */
  reject: boolean;
  /** Post-edit parse error (for the rejection message or the non-fatal
   *  recovery note), or null when the result parses clean. */
  issue: string | null;
}

/**
 * Decide whether an edit may land. The rule: an edit must not turn a
 * syntactically-CLEAN file broken. A file that was already broken (or a
 * language we don't hard-reject) never blocks — the model may be mid-fix — so
 * we reject only when `before` parsed clean and `after` does not.
 *
 * @param before content before the edit, or null for a new file (clean baseline)
 * @param after  content the edit would write
 */
export function checkEditSyntax(filePath: string, before: string | null, after: string): EditSyntaxVerdict {
  const issue = validateSyntax(filePath, after);
  if (issue === null) return { reject: false, issue: null };
  if (!HARD_REJECT_RE.test(filePath.toLowerCase())) return { reject: false, issue };
  const beforeIssue = before === null ? null : validateSyntax(filePath, before);
  // `after` is broken; reject only if `before` was clean (the edit caused it).
  return { reject: beforeIssue === null, issue };
}

/**
 * File types that are ZIP or binary containers, and the tool that builds each.
 * `write` takes a JS string, so it CANNOT produce one of these — a write here
 * is always a model improvising the deliverable it was asked for because the
 * real tool wasn't in its schema (see ESSENTIAL_TOOLS_ORDER, model-tiers.ts).
 */
const BINARY_CONTAINER_TOOLS: Readonly<Record<string, string>> = {
  pptx: "presentation", docx: "document", xlsx: "spreadsheet", pdf: "pdf",
};

/** A container file already carries its format signature; anything else is text. */
function hasContainerSignature(ext: string, content: string): boolean {
  if (ext === "pdf") return content.startsWith("%PDF-");
  // OOXML is a zip: "PK" then 0x03 0x04, spelled by code point because the
  // repo's source gate refuses raw control bytes in a literal.
  return content.startsWith("PK")
    && content.charCodeAt(2) === 3 && content.charCodeAt(3) === 4;
}

/**
 * Reject writing text into a binary-container file, naming the tool that makes
 * one. Returns null when the write is fine.
 *
 * Deliberately NOT part of checkEditSyntax: `allow_syntax_errors` exists for a
 * user who knowingly wants unparseable content, and no user knowingly wants an
 * 11-byte .pptx. The point is that the failure lands HERE, at the mistake,
 * instead of as a truthful-sounding "it's built" the user only discovers when
 * the file opens empty.
 */
export function binaryContainerRejection(filePath: string, content: string): string | null {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const tool = BINARY_CONTAINER_TOOLS[ext];
  if (!tool || hasContainerSignature(ext, content)) return null;
  return (
    `Write NOT applied — a .${ext} is a binary container, and this wrote ${content.length} ` +
    `bytes of text into it. The file would exist but open as corrupt.\n\n` +
    `Use the \`${tool}\` tool to build it (e.g. \`${tool}({ action: "create", file_path: "${filePath}" , … })\`). ` +
    `If \`${tool}\` is not in your schema, say so plainly — do NOT substitute a text file with this extension ` +
    `and do NOT report the deliverable as produced.`
  );
}

/**
 * Refuse a text edit of a binary file, naming the tool that edits it. The edit
 * tools read a file as UTF-8 and write it back, which turns every byte that is
 * not valid UTF-8 into a replacement character: the file keeps its "PK" start
 * (so binaryContainerRejection passes it) and opens as corrupt. Live
 * 2026-11-25: a figures correction edited a .pptx with `edit` and the deck was
 * lost, with nothing to restore it from. Returns null for a text file.
 */
export function binaryEditRejection(filePath: string, bytes: Buffer): string | null {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const tool = BINARY_CONTAINER_TOOLS[ext];
  if (!tool && !bytes.includes(0)) return null;
  const route = tool
    ? `Use the \`${tool}\` tool to change it (read it with \`read\`, then \`${tool}\`'s edit actions).`
    : "No text edit tool can change it; rebuild it with the tool that made it.";
  return `Edit NOT applied — ${filePath} is a binary file, and a text edit would corrupt it. The file is UNCHANGED. ${route}`;
}

/** The message returned when a write-time edit is rejected for introducing a
 *  syntax error. Shared by every edit/write sink so the guidance can't drift. */
export function syntaxRejectionMessage(filePath: string, issue: string): string {
  return (
    `Edit NOT applied — it would introduce a syntax error into a file that ` +
    `currently parses clean, corrupting ${filePath}:\n\n${issue}\n\n` +
    `The file is UNCHANGED on disk. Re-read the region, fix your replacement ` +
    `text (watch for an unbalanced brace/paren/bracket, a missing comma, or a ` +
    `truncated string or expression), and try the edit again.\n\n` +
    `If the USER explicitly asked for this change knowing it breaks the file ` +
    `(intentional breakage, mid-refactor state, test fixture), retry with ` +
    `allow_syntax_errors:true. Never set it on your own initiative.`
  );
}
