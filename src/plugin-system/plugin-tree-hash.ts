// One hash over everything a plugin can run: every file under its folder,
// recursively (node_modules included), so a grant bound to it asks again when
// any file is changed, added or removed, not only the manifest or the entry
// file. A link inside the folder is recorded by where it points (its target
// is hashed as its own file); a link that leaves the folder, or points at
// nothing, makes the plugin unverifiable, as does a folder over the caps, an
// entry point outside the folder, or a pipe, socket or device inside it.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { join, posix, relative, resolve, sep, win32 } from "node:path";

export const PLUGIN_TREE_LIMITS = { maxBytes: 50 * 1024 * 1024, maxFiles: 5_000 } as const;

export type PluginTreeProblem = "too-large" | "outside-link" | "outside-entry" | "special-file";

const PROBLEM_TEXT: Record<PluginTreeProblem, string> = {
  "too-large": "Plugin folder is too large to verify",
  "outside-link": "Plugin folder has a link that points outside it or nowhere",
  "outside-entry": "Plugin entry point is outside its folder",
  "special-file": "Plugin folder holds a pipe, socket or device, which cannot be verified",
};

/** A plugin folder whose contents cannot be bound to one hash. */
export class PluginTreeUnverifiableError extends Error {
  constructor(readonly problem: PluginTreeProblem, detail: string) {
    super(`${PROBLEM_TEXT[problem]} (${detail})`);
    this.name = "PluginTreeUnverifiableError";
  }
}

type TreeEntry = { rel: string; abs: string } | { rel: string; link: string };

const inside = (root: string, target: string): string | null => {
  const rel = relative(root, target);
  const leaves = rel === ".." || rel.startsWith(`..${sep}`) || /^[a-zA-Z]:/.test(rel) || rel.startsWith(sep);
  return leaves ? null : rel;
};

/**
 * What one folder entry is to the hash. Anything but a link, a folder or a
 * regular file (a FIFO, a socket, a device) has no bytes the hash could bind,
 * yet a plugin could read from it at run time, so it refuses the plugin.
 */
export function pluginTreeEntryKind(stat: Pick<Stats, "isSymbolicLink" | "isDirectory" | "isFile">): "link" | "dir" | "file" | "special" {
  if (stat.isSymbolicLink()) return "link";
  if (stat.isDirectory()) return "dir";
  return stat.isFile() ? "file" : "special";
}

/**
 * The file a manifest's `entryPoint` names inside `pluginDir`, refused unless
 * it stays there: an absolute path, a `..` that climbs out, or a link that
 * resolves outside the folder would import code the folder hash never covered,
 * so a grant for the folder would not be a grant for what runs. An entry that
 * does not exist yet is returned as named; the caller reports it missing.
 */
export function pluginEntryPath(pluginDir: string, entryPoint: string): string {
  const refuse = () => new PluginTreeUnverifiableError("outside-entry", entryPoint);
  if (posix.isAbsolute(entryPoint) || win32.isAbsolute(entryPoint)) throw refuse();
  const entryPath = resolve(pluginDir, entryPoint);
  if (inside(resolve(pluginDir), entryPath) === null) throw refuse();
  if (existsSync(entryPath) && inside(realpathSync(pluginDir), realpathSync(entryPath)) === null) throw refuse();
  return entryPath;
}

function collect(root: string, limits: { maxBytes: number; maxFiles: number }): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let bytes = 0;
  let dirs = 0;
  const tooLarge = () => new PluginTreeUnverifiableError("too-large", `over ${limits.maxBytes} bytes or ${limits.maxFiles} files`);
  const walk = (dir: string): void => {
    // Folders count against the file cap too, so a tree of empty folders ends.
    if (++dirs > limits.maxFiles) throw tooLarge();
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join("/");
      const stat = lstatSync(abs);
      const kind = pluginTreeEntryKind(stat);
      if (kind === "special") throw new PluginTreeUnverifiableError("special-file", rel);
      if (kind === "link") {
        let target: string | null = null;
        try { target = inside(root, realpathSync(abs)); } catch { /* points nowhere */ }
        if (target === null) throw new PluginTreeUnverifiableError("outside-link", rel);
        entries.push({ rel, link: target.split(sep).join("/") });
      } else if (kind === "dir") {
        walk(abs);
        continue;
      } else {
        bytes += stat.size;
        entries.push({ rel, abs });
      }
      if (entries.length > limits.maxFiles || bytes > limits.maxBytes) throw tooLarge();
    }
  };
  walk(root);
  return entries;
}

/**
 * sha256 over the plugin folder: its entries sorted by relative POSIX path,
 * each as its kind, path, and either its bytes or its link target. Throws
 * `PluginTreeUnverifiableError` when the folder is over `limits` or holds a
 * link out of it.
 */
export function pluginTreeHash(dir: string, limits: { maxBytes: number; maxFiles: number } = PLUGIN_TREE_LIMITS): string {
  const root = realpathSync(dir);
  const entries = collect(root, limits).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  let read = 0;
  for (const entry of entries) {
    if ("link" in entry) { hash.update(`link\0${entry.rel}\0${entry.link}\0`); continue; }
    const bytes = readFileSync(entry.abs);
    read += bytes.length;
    if (read > limits.maxBytes) throw new PluginTreeUnverifiableError("too-large", `over ${limits.maxBytes} bytes`);
    hash.update(`file\0${entry.rel}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}
