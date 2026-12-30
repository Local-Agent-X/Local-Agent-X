/**
 * Reading a command's own words: which are options, which are an option's
 * value, and what an on/off option ends up set to. Shared by the publish table
 * (publish-operation-table.ts) and Vercel's matcher (publish-operation-vercel.ts).
 * `start` is the first word after the command. Words after `--` are arguments,
 * never options: `npm run deploy -- --help` runs the deploy script.
 */

/** Words that are not options (nor the value of a known value-taking one).
 *  `valueFlags` lists options whose value is the NEXT word: one missing there
 *  leaves its value looking like the subcommand. */
export function positionals(words: string[], start: number, valueFlags: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (let i = start; i < words.length; i++) {
    const w = words[i];
    if (w === "--") { out.push(...words.slice(i + 1)); break; }
    if (w.startsWith("-")) {
      if (!w.includes("=") && valueFlags.has(w)) i++;
      continue;
    }
    out.push(w);
  }
  return out;
}

function beforeSeparator(words: string[], start: number): string[] {
  const end = words.indexOf("--", start);
  return words.slice(start, end < 0 ? undefined : end);
}

export function hasFlag(words: string[], start: number, ...flags: string[]): boolean {
  return beforeSeparator(words, start).some((w) => flags.some((f) => w === f || w.startsWith(`${f}=`)));
}

/** The value of the first of `flags` the command gives. */
export function flagValue(words: string[], start: number, ...flags: string[]): string | undefined {
  const own = beforeSeparator(words, start);
  for (let i = 0; i < own.length; i++) {
    for (const flag of flags) {
      if (own[i] === flag) return own[i + 1];
      if (own[i].startsWith(`${flag}=`)) return own[i].slice(flag.length + 1);
    }
  }
  return undefined;
}

export const isHelp = (words: string[], start: number) => hasFlag(words, start, "--help", "-h");

const OFF = /^(?:false|0|no|off)$/i;

/**
 * Is the on/off option `flags` names on when the command runs? The last mention
 * wins, and `--dry-run=false`, `--dry-run false` and `--no-dry-run` turn it off:
 * a command that only looks like a preview publishes. A word that is another
 * option's value (`--tag --dry-run`) is not the option.
 */
export function isSwitchedOn(words: string[], start: number, flags: readonly string[], valueFlags: ReadonlySet<string> = new Set()): boolean {
  const own = beforeSeparator(words, start);
  let on = false;
  for (let i = 0; i < own.length; i++) {
    const w = own[i];
    if (valueFlags.has(w)) { i++; continue; }
    if (flags.includes(w)) on = !OFF.test(own[i + 1] ?? "");
    else if (flags.some((f) => w.startsWith(`${f}=`))) on = !OFF.test(w.slice(w.indexOf("=") + 1));
    else if (flags.some((f) => f.startsWith("--") && w === `--no-${f.slice(2)}`)) on = false;
  }
  return on;
}
