// A search prints lines out of files it found itself. The call names a folder,
// so judging its path argument judged none of them: `grep PASS` over a project
// showed `.env`'s values and the lines of `certs/server.key` (2026-12-25). The
// tool says whose each line is (types.ts PrintedFileText `located`), and each
// is judged here by that file: a dotenv file's line keeps its name and loses
// its value, any other credential file's line is left out and counted.

import { isAbsolute, resolve } from "node:path";
import { detectSecretsInOutput, isSensitivePath, maskSecretValues } from "../data-lineage/index.js";
import { isSanctionedWorkRootEnvFile, realpathDeep } from "../security/layer/index.js";
import { isDotenvFile, isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { withMetadata } from "../tools/result-helpers.js";
import type { ToolResult } from "../types.js";
import { isDotenvByAnotherName, letGoOfDropped, templateMask } from "./command-files.js";
import { dotenvLinesShown } from "./dotenv-view.js";

const LOCATOR = /([:-])(\d+)\1/g;

type Judgement = "ordinary" | "dotenv" | "template" | "sensitive";

function judge(at: string): Judgement {
  if (isEnvTemplate(at)) return isDotenvByAnotherName(at) ? "dotenv" : "template";
  return !isSensitivePath(at) ? "ordinary" : isDotenvFile(at) ? "dotenv" : "sensitive";
}

function realPathOf(path: string, root: string | undefined): string {
  const at = isAbsolute(path) || !root ? path : resolve(root, path);
  try { return realpathDeep(at); } catch { return at; }
}

/** The file a line is printed of, and where its own text starts. Where two of
 *  the files could own it, the one to be careful with does. */
function ownerOf(line: string, files: ReadonlyMap<string, { at: string; is: Judgement }>, longest: number): { path: string; textAt: number } | null {
  let owner: { path: string; textAt: number } | null = null;
  for (const m of line.matchAll(LOCATOR)) {
    if (m.index > longest) break;
    const path = line.slice(0, m.index);
    const is = files.get(path)?.is;
    if (!is) continue;
    if (!owner || is !== "ordinary") owner = { path, textAt: m.index + m[0].length };
    if (is !== "ordinary") break;
  }
  return owner;
}

export function maskPrintedFiles(result: ToolResult, sessionId: string | undefined): ToolResult {
  const prints = result._prints;
  if (!prints || !("located" in prints) || typeof result.content !== "string") return result;
  const files = new Map(prints.located.map((path) => {
    const at = realPathOf(path, prints.root);
    return [path, { at, is: judge(at) }] as const;
  }));
  if (![...files.values()].some((f) => f.is !== "ordinary")) return result;

  const longest = Math.max(...[...files.keys()].map((p) => p.length));
  const lines: Array<string | null> = result.content.split("\n");
  const ofDotenv = new Map<string, Array<{ i: number; textAt: number }>>();
  const leftOut = new Map<string, number>();
  lines.forEach((line, i) => {
    const owner = ownerOf(line!, files, longest);
    const is = owner && files.get(owner.path)!.is;
    if (is === "sensitive") {
      leftOut.set(owner!.path, (leftOut.get(owner!.path) ?? 0) + 1);
      lines[i] = null;
    } else if (is === "dotenv" || is === "template") {
      const printed = ofDotenv.get(owner!.path) ?? [];
      printed.push({ i, textAt: owner!.textAt });
      ofDotenv.set(owner!.path, printed);
    }
  });

  let masked = 0;
  for (const [path, printed] of ofDotenv) {
    if (files.get(path)!.is === "template") {
      const mask = templateMask(files.get(path)!.at);
      for (const { i, textAt } of printed) {
        const shown = maskSecretValues(mask.mask(lines[i]!.slice(textAt)), { knownOnly: true, vendorShapes: true });
        masked += shown.masked;
        lines[i] = lines[i]!.slice(0, textAt) + shown.text;
      }
      masked += mask.count;
      continue;
    }
    const texts = printed.map(({ i, textAt }) => lines[i]!.slice(textAt));
    // The session's own scaffold is shown as `read` shows it.
    if (isSanctionedWorkRootEnvFile(sessionId, files.get(path)!.at) && !detectSecretsInOutput(texts.join("\n"), "withhold:work-root-env").structured) continue;
    letGoOfDropped(files.get(path)!.at);
    // Numbered, as the file's own lines: one it does not recognise is hidden.
    const shown = dotenvLinesShown(texts.map((t) => `0\t${t}`).join("\n"), files.get(path)!.at);
    masked += shown.masked;
    shown.text.split("\n").forEach((line, k) => { const { i, textAt } = printed[k]; lines[i] = lines[i]!.slice(0, textAt) + line.slice(2); });
  }
  if (masked === 0 && leftOut.size === 0) return result;

  const notes = [
    ...(masked > 0 ? ["[values masked in dotenv files: their names are shown and their values never are.]"] : []),
    ...[...leftOut].map(([path, n]) => `[${n} line${n === 1 ? "" : "s"} of ${path} not shown: it is a credential file.]`),
  ];
  const content = [...lines.filter((l) => l !== null), ...notes].join("\n");
  return withMetadata({ ...result, content }, { values_masked: masked, ...(leftOut.size > 0 ? { files_left_out: leftOut.size } : {}) });
}
