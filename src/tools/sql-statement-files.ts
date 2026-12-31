/**
 * The files a SQL statement makes the database engine open besides the database
 * it runs on: what ATTACH opens and what VACUUM INTO writes. Asked before the
 * statement runs, by the security layer, which judges each file as it judges the
 * write tool's path, and by the tool on its own connection.
 *
 * The driver (better-sqlite3) exposes no authorizer, so the answer is read from
 * the program the engine itself compiled the statement to (EXPLAIN, which runs
 * nothing), never from the statement's words. In that program a file named
 * plainly is one constant. One the statement works out (an expression, a query)
 * is known only when it runs, so it is refused.
 *
 * A pragma that takes a folder acts while it is compiled, EXPLAIN included, so it
 * is refused before that. An SQL name has no escapes: a statement that sets one
 * holds its name as it stands. load_extension() is off in the driver, and no
 * other function or virtual table it has opens a file.
 */
import { resolve } from "node:path";
import Database from "better-sqlite3";

export type StatementFiles = { files: string[] } | { refused: string };

// The first word settles what a statement is, and these open no file. A leading
// blank is all the engine and this pattern both skip, so neither reads another word.
const DATA_STATEMENT = /^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;
const EXPLAINED = /^\s*EXPLAIN\b/i;
const FOLDER_PRAGMA = /(?:temp|data)_store_directory/i;
const FOLDER_REFUSED = "temp_store_directory and data_store_directory change where all of Local Agent X keeps its database files, so they can't be read or set here.";
const NAME_IT_PLAINLY = "ATTACH and VACUUM INTO take a plain path in quotes here, such as 'C:/folder/copy.db': not an expression, a query or a file: address.";

interface Step { opcode: string; p1: number; p2: number; p4: string | null }

/** All a program does when the only thing it works with is constants. */
const CONSTANT_STEPS = new Set(["Init", "Goto", "Halt", "Expire", "String8", "String", "Null", "Integer", "Blob", "Vacuum", "Function"]);

/** The register a step takes a file's name from, or null for a step that opens none. */
function nameRegister(step: Step): number | null {
  if (step.opcode === "Vacuum") return step.p2 === 0 ? null : step.p2;
  return step.opcode === "Function" && step.p4?.startsWith("sqlite_attach(") ? step.p2 : null;
}

/** What `query` would open when run on `db`. Throws what the engine says of a
 *  statement it cannot compile there. */
export function statementFiles(db: Database.Database, query: string): StatementFiles {
  if (DATA_STATEMENT.test(query)) return { files: [] };
  if (FOLDER_PRAGMA.test(query)) return { refused: FOLDER_REFUSED };
  if (EXPLAINED.test(query)) return { files: [] };
  const program = db.prepare(`EXPLAIN ${query}`).all() as Step[];
  const opening = program.map(nameRegister).filter((register) => register !== null);
  if (opening.length === 0) return { files: [] };
  const names = program.filter((step) => step.opcode.startsWith("String") && step.p2 === opening[0]);
  const plain = opening.length === 1 && names.length === 1 && program.every((step) => CONSTANT_STEPS.has(step.opcode))
    && program.filter((step) => step.opcode === "Function").every((step) => nameRegister(step) !== null);
  const name = names[0]?.p4 ?? "";
  if (!plain || /^file:/i.test(name)) return { refused: NAME_IT_PLAINLY };
  if (name === "" || name === ":memory:") return { files: [] };
  // The engine takes a relative name from the process's folder. A name with two
  // leading separators that Node reads as a local path is one Windows does not.
  const file = resolve(name);
  if (process.platform === "win32" && /^[\\/]{2}/.test(name) && !/^[\\/]{2}/.test(file)) return { refused: NAME_IT_PLAINLY };
  return { files: [file] };
}

/** The same, asked on a connection with no database behind it, before the call's own
 *  is opened. A plainly named file reads the same there. A statement that does not
 *  compile there names its file with something of the database's, if it names one:
 *  the tool, which has that database, refuses it. */
export function filesNamedInSql(query: string): StatementFiles {
  if (DATA_STATEMENT.test(query)) return { files: [] };
  const db = new Database(":memory:");
  try { return statementFiles(db, query); } catch { return { files: [] }; } finally { db.close(); }
}
