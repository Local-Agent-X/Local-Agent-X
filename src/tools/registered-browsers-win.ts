/**
 * Is a program one of this computer's web browsers? By Windows' own record of
 * what opens http addresses, the one Default apps in its settings is made from
 * (RegisteredApplications → URLAssociations), plus the program the user's http
 * links open in now. Never by a list of browser names.
 *
 * A browser installed from the Store is recorded by its package, whose folder
 * holds its programs. Read afresh each time: one can be installed at any time.
 *
 * Windows only; null elsewhere, or when the record can't be read.
 */
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";

type Koffi = typeof import("koffi");

interface RegistryApi {
  RegOpenKeyExW: (root: number, key: string, options: number, access: number, out: unknown[]) => number;
  RegEnumValueW: (key: unknown, index: number, name: Buffer, nameChars: number[], reserved: null, type: null, data: null, size: null) => number;
  RegGetValueW: (root: number, key: string, value: string, flags: number, type: null, data: Buffer, size: number[]) => number;
  RegCloseKey: (key: unknown) => number;
}

// The predefined keys are 32-bit numbers, widened with their sign.
const HKEY_CLASSES_ROOT = 0x80000000 | 0, HKEY_CURRENT_USER = 0x80000001 | 0, HKEY_LOCAL_MACHINE = 0x80000002 | 0;
const KEY_READ = 0x20019;
const RRF_RT_REG_SZ = 0x2; // expands %ProgramFiles% and the like
const TEXT_MAX = 2048;
const USER_CHOICE = "Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice";

let api: RegistryApi | null | undefined;

function registry(): RegistryApi | null {
  if (api !== undefined) return api;
  try {
    const advapi = (createRequire(import.meta.url)("koffi") as Koffi).load("advapi32.dll");
    api = {
      RegOpenKeyExW: advapi.func("long __stdcall RegOpenKeyExW(intptr_t root, str16 key, uint32 options, uint32 access, _Out_ void **out)"),
      RegEnumValueW: advapi.func("long __stdcall RegEnumValueW(void *key, uint32 index, _Out_ uint8_t *name, _Inout_ uint32 *nameChars, void *reserved, void *type, void *data, void *size)"),
      RegGetValueW: advapi.func("long __stdcall RegGetValueW(intptr_t root, str16 key, str16 value, uint32 flags, void *type, _Out_ uint8_t *data, _Inout_ uint32 *size)"),
      RegCloseKey: advapi.func("long __stdcall RegCloseKey(void *key)"),
    };
  } catch {
    api = null; // not Windows, or koffi unavailable: the caller treats the answer as unknown
  }
  return api;
}

function textOf(r: RegistryApi, root: number, key: string, value: string): string {
  const data = Buffer.alloc(TEXT_MAX * 2), size = [data.length];
  if (r.RegGetValueW(root, key, value, RRF_RT_REG_SZ, null, data, size) !== 0) return "";
  return data.toString("utf16le", 0, size[0]).replace(/\0+$/, "");
}

function valueNames(r: RegistryApi, root: number, key: string): string[] {
  const out: unknown[] = [null], names: string[] = [];
  if (r.RegOpenKeyExW(root, key, 0, KEY_READ, out) !== 0) return names;
  try {
    for (let i = 0; ; i++) {
      const name = Buffer.alloc(TEXT_MAX * 2), chars = [TEXT_MAX];
      if (r.RegEnumValueW(out[0], i, name, chars, null, null, null, null) !== 0) return names;
      names.push(name.toString("utf16le", 0, chars[0] * 2));
    }
  } finally { r.RegCloseKey(out[0]); }
}

/** One browser's record: the command that opens an address in it, and its Store app's id ("" for none). */
export interface BrowserRecord { command: string; storeApp: string }

function browserRecords(r: RegistryApi): BrowserRecord[] {
  const kinds = new Set([textOf(r, HKEY_CURRENT_USER, USER_CHOICE, "ProgId")]);
  for (const root of [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER]) {
    for (const app of valueNames(r, root, "Software\\RegisteredApplications")) {
      const capabilities = textOf(r, root, "Software\\RegisteredApplications", app);
      if (capabilities) kinds.add(textOf(r, root, `${capabilities}\\URLAssociations`, "http"));
    }
  }
  kinds.delete("");
  return [...kinds].map((kind) => ({
    command: textOf(r, HKEY_CLASSES_ROOT, `${kind}\\shell\\open\\command`, ""),
    storeApp: textOf(r, HKEY_CLASSES_ROOT, `${kind}\\Application`, "AppUserModelID"),
  }));
}

/** The file itself, however it was named: short names and links resolved. */
function fileOf(path: string): string {
  try { return realpathSync.native(path).toLowerCase(); } catch { return path.toLowerCase(); }
}

/** Is this program the one a record names, or one out of its Store package? */
export function isBrowserOf(records: readonly BrowserRecord[], program: string): boolean {
  const file = fileOf(program);
  // ...\WindowsApps\<name>_<version>_<arch>_<resources>_<publisher>\... holds the package <name>_<publisher>.
  const store = /\\windowsapps\\([^\\_]+)_[^\\]*_([^\\_]+)\\/i.exec(program);
  const family = store ? `${store[1]}_${store[2]}!`.toLowerCase() : null;
  return records.some(({ command, storeApp }) => {
    const named = /^\s*"([^"]+)"/.exec(command) ?? /^\s*(.+?\.exe)(?=\s|$)/i.exec(command);
    return (named !== null && fileOf(named[1]) === file) || (family !== null && storeApp.toLowerCase().startsWith(family));
  });
}

/** Does this program open web addresses on this computer? Null when that can't be told. */
export function isRegisteredBrowser(program: string): boolean | null {
  const r = registry();
  const records = r && program ? browserRecords(r) : [];
  return records.length > 0 ? isBrowserOf(records, program) : null;
}
