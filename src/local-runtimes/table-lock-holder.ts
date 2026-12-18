/**
 * The process that holds a model's file-read tables in RAM (table-lock.ts).
 *
 * It maps each byte range of the model file read-only and asks the OS to lock
 * the pages in memory. The runtime maps the same file, and the OS backs both
 * mappings with the same physical pages, so the runtime's reads stay in RAM.
 * The lock lasts as long as this process: it exits when its stdin closes,
 * which is when the server ends it or the server itself exits.
 *
 * A separate process, not the server: 13 GB in the server's own working set
 * would read as the app's memory, and a crash here cannot take the server down.
 *
 * Run as: node table-lock-holder.js '<json {path, ranges:[{start,bytes}]}>'
 * It prints one JSON line, {locked, ms} or {error}, then waits.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/** Mapping offsets are rounded down to this: Windows' allocation granularity,
 *  and a multiple of every page size (4 KiB, 16 KiB on Apple silicon). */
const MAP_ALIGN = 65_536;
/** Working-set room above the locked bytes, for the process's own pages. */
const WORKING_SET_SLACK = 256 * 2 ** 20;

export interface LockRequest { path: string; ranges: Array<{ start: number; bytes: number }> }

type Koffi = typeof import("koffi");

function aligned(start: number, bytes: number): { offset: number; length: number } {
  const offset = Math.floor(start / MAP_ALIGN) * MAP_ALIGN;
  return { offset, length: bytes + (start - offset) };
}

function lockWindows(koffi: Koffi, req: LockRequest, total: number): void {
  const k = koffi.load("kernel32.dll");
  const CreateFileW = k.func("void * __stdcall CreateFileW(str16 name, uint32 access, uint32 share, void *sa, uint32 disposition, uint32 flags, void *template)");
  const CreateFileMappingW = k.func("void * __stdcall CreateFileMappingW(void *file, void *sa, uint32 protect, uint32 high, uint32 low, void *name)");
  const MapViewOfFile = k.func("void * __stdcall MapViewOfFile(void *map, uint32 access, uint32 high, uint32 low, size_t bytes)");
  const VirtualLock = k.func("bool __stdcall VirtualLock(void *at, size_t bytes)");
  const GetCurrentProcess = k.func("void * __stdcall GetCurrentProcess()");
  const SetProcessWorkingSetSizeEx = k.func("bool __stdcall SetProcessWorkingSetSizeEx(void *proc, size_t min, size_t max, uint32 flags)");
  const GetLastError = k.func("uint32 __stdcall GetLastError()");
  const fail = (what: string): never => { throw new Error(`${what} failed (Windows error ${GetLastError()})`); };

  // VirtualLock can lock no more than the working set's minimum.
  if (!SetProcessWorkingSetSizeEx(GetCurrentProcess(), total + WORKING_SET_SLACK, total + 4 * WORKING_SET_SLACK, 0)) fail("SetProcessWorkingSetSizeEx");
  // GENERIC_READ; share read, write and delete so the runtime and an update
  // can still open, replace or remove the file; OPEN_EXISTING.
  const file = CreateFileW(req.path, 0x8000_0000, 7, null, 3, 0x80, null);
  if (!file || koffi.address(file) === BigInt.asUintN(64, -1n)) fail("CreateFileW");
  const mapping = CreateFileMappingW(file, null, 0x02 /* PAGE_READONLY */, 0, 0, null) ?? fail("CreateFileMappingW");
  for (const { start, bytes } of req.ranges) {
    const { offset, length } = aligned(start, bytes);
    const view = MapViewOfFile(mapping, 0x04 /* FILE_MAP_READ */, Math.floor(offset / 2 ** 32), offset % 2 ** 32, length) ?? fail("MapViewOfFile");
    if (!VirtualLock(view, length)) fail("VirtualLock");
  }
}

function lockPosix(koffi: Koffi, req: LockRequest): void {
  const libc = koffi.load(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
  const open = libc.func("int open(str path, int flags)");
  const mmap = libc.func("void *mmap(void *at, size_t length, int prot, int flags, int fd, int64 offset)");
  const mlock = libc.func("int mlock(void *at, size_t length)");
  const fd = open(req.path, 0 /* O_RDONLY */);
  if (fd < 0) throw new Error(`open failed (errno ${koffi.errno()})`);
  for (const { start, bytes } of req.ranges) {
    const { offset, length } = aligned(start, bytes);
    const view = mmap(null, length, 1 /* PROT_READ */, 1 /* MAP_SHARED */, fd, offset);
    if (!view || koffi.address(view) === BigInt.asUintN(64, -1n)) throw new Error(`mmap failed (errno ${koffi.errno()})`);
    // RLIMIT_MEMLOCK caps this for an unprivileged process on Linux; the
    // error says so and the server goes on without a lock.
    if (mlock(view, length) !== 0) throw new Error(`mlock failed (errno ${koffi.errno()})`);
  }
}

/** Lock every range of the request in RAM, in this process. Throws with the
 *  OS's reason when it cannot. */
export function lockRanges(req: LockRequest): { locked: number; ms: number } {
  const t0 = Date.now();
  const koffi = createRequire(import.meta.url)("koffi") as Koffi;
  const total = req.ranges.reduce((sum, r) => sum + r.bytes + MAP_ALIGN, 0);
  if (process.platform === "win32") lockWindows(koffi, req, total);
  else lockPosix(koffi, req);
  return { locked: req.ranges.reduce((sum, r) => sum + r.bytes, 0), ms: Date.now() - t0 };
}

function main(): void {
  try {
    process.stdout.write(`${JSON.stringify(lockRanges(JSON.parse(process.argv[2] ?? "{}") as LockRequest))}\n`);
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ error: (e as Error).message })}\n`);
    process.exit(1);
  }
  // Hold until the server closes our stdin or exits.
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
  process.stdin.resume();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
