/**
 * The files a database's rollback journal sends the engine to. A journal left by a
 * transaction over several databases ends with the name of the one they share (the
 * super-journal), which lists the journals of all of them. The engine looks at each
 * as soon as it opens the database, before any statement runs, so the SQL tools ask
 * this first, of their database and of every file a statement attaches.
 *
 * Read as the engine reads it: the last 16 bytes are the name's length, its checksum
 * and the journal's magic number. The checksum is not asked for: a name it would
 * discard is judged as well.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { onOtherComputerThan } from "../security/layer/local-path.js";
import { win32OpenedName } from "../security/layer/on-disk-name.js";

const MAGIC = Buffer.from("d9d505f920a163d7", "hex");
const TRAILER = 16;
const LONGEST_NAME = 64 * 1024;

const missing = (e: unknown): boolean => /^(?:ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? "");

/** The super-journal a journal names, or null. */
function superJournalOf(journal: string): string | null {
  let fd: number;
  try { fd = openSync(journal, "r"); } catch (e) { if (missing(e)) return null; throw e; }
  try {
    const size = fstatSync(fd).size, trailer = Buffer.alloc(TRAILER);
    if (size < TRAILER || readSync(fd, trailer, 0, TRAILER, size - TRAILER) < TRAILER || !trailer.subarray(8).equals(MAGIC)) return null;
    const length = trailer.readUInt32BE(0);
    if (length === 0 || length > Math.min(size - TRAILER, LONGEST_NAME)) return null;
    const name = Buffer.alloc(length);
    readSync(fd, name, 0, length, size - TRAILER - length);
    return name.toString("utf-8").split("\0")[0];
  } finally { closeSync(fd); }
}

const leadsTo = (place: string): string =>
  `the journal beside it leads to ${place}, on another computer. Remove or restore the journal with the program that made it, or use a copy of the database without its journal.`;

/** Why the database in `file` is not to be opened, or null. Windows drops the dots and
 *  blanks a name ends with, so the engine's journal is beside the name without them. */
export function journalElsewhere(file: string): string | null {
  return journalNamesElsewhere(file) ?? (process.platform === "win32" ? journalNamesElsewhere(win32OpenedName(file)) : null);
}

function journalNamesElsewhere(file: string): string | null {
  const far = (name: string): boolean => name !== "" && onOtherComputerThan([file], resolve(dirname(file), name));
  try {
    const shared = superJournalOf(`${file}-journal`);
    if (shared === null) return null;
    if (far(shared)) return leadsTo(shared);
    const listed = readFileSync(resolve(shared), "utf-8").split("\0").find(far);
    return listed === undefined ? null : leadsTo(listed);
  } catch (e) {
    return missing(e) ? null : `the journal beside it could not be read (${(e as Error).message})`;
  }
}
