// What the server can still say about the process that started it (the desktop
// app) once that process has died: its exit code, and how much memory the
// machine had in the two minutes before.
//
// The exit code tells the ends apart: another program ended it, it crashed, or
// it ran out of memory. Windows keeps a dead process's code only while someone
// holds a handle to it, so the handle is opened while the parent is alive and
// kept until this server exits. A process on macOS or Linux can read the exit
// code of its own children only, never its parent's, so there it is null and
// the memory readings are what is left.
import { createRequire } from "node:module";
import { freemem } from "node:os";
import { writeDesktopExit, type MemorySample } from "./desktop-contract/desktop-exit.js";

type Koffi = typeof import("koffi");

/** Readings kept: two minutes at lifecycle.ts's five-second heartbeat. */
const SAMPLES_KEPT = 24;
const SYNCHRONIZE = 0x0010_0000;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WAIT_OBJECT_0 = 0;
/** sizeof(MEMORYSTATUSEX) */
const MEMORYSTATUSEX_SIZE = 64;

interface MemoryStatus { dwLength: number; ullTotalPageFile?: number | bigint; ullAvailPageFile?: number | bigint }

interface Kernel32 {
  OpenProcess: (access: number, inherit: boolean, pid: number) => unknown;
  WaitForSingleObject: (handle: unknown, ms: number) => number;
  GetExitCodeProcess: (handle: unknown, code: number[]) => boolean;
  GlobalMemoryStatusEx: (status: MemoryStatus) => boolean;
}

let api: Kernel32 | null | undefined;

function kernel32(): Kernel32 | null {
  if (api !== undefined) return api;
  if (process.platform !== "win32") return (api = null);
  try {
    const koffi = createRequire(import.meta.url)("koffi") as Koffi;
    koffi.struct("LAX_PW_MEMORYSTATUSEX", {
      dwLength: "uint32", dwMemoryLoad: "uint32", ullTotalPhys: "uint64", ullAvailPhys: "uint64",
      ullTotalPageFile: "uint64", ullAvailPageFile: "uint64", ullTotalVirtual: "uint64", ullAvailVirtual: "uint64",
      ullAvailExtendedVirtual: "uint64",
    });
    const k = koffi.load("kernel32.dll");
    api = {
      OpenProcess: k.func("void * __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)"),
      WaitForSingleObject: k.func("uint32 __stdcall WaitForSingleObject(void *handle, uint32 ms)"),
      GetExitCodeProcess: k.func("bool __stdcall GetExitCodeProcess(void *handle, _Out_ uint32 *code)"),
      GlobalMemoryStatusEx: k.func("bool __stdcall GlobalMemoryStatusEx(_Inout_ LAX_PW_MEMORYSTATUSEX *status)"),
    };
  } catch {
    api = null; // koffi unavailable: the end is still recorded, without a code
  }
  return api;
}

export function readMemory(): MemorySample {
  const status: MemoryStatus = { dwLength: MEMORYSTATUSEX_SIZE };
  const read = kernel32()?.GlobalMemoryStatusEx(status) ?? false;
  return {
    at: new Date().toISOString(),
    freeRam: freemem(),
    freeCommit: read ? Number(status.ullAvailPageFile) : null,
    commitLimit: read ? Number(status.ullTotalPageFile) : null,
  };
}

export interface ParentWatch {
  /** Take a memory reading; called while the parent is alive. */
  sample(): void;
  /** The parent has died: write what is known for the next desktop start, and
   *  return it in a few words for the log. Never throws. */
  recordExit(dataDir: string): string;
}

export function watchParent(pid: number): ParentWatch {
  const k = kernel32();
  const handle = k?.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) ?? null;
  const memory: MemorySample[] = [readMemory()];

  const exitCode = (): number | null => {
    // Asked only of a process that has ended: a live one reads as 259.
    if (!k || !handle || k.WaitForSingleObject(handle, 0) !== WAIT_OBJECT_0) return null;
    const code = [0];
    return k.GetExitCodeProcess(handle, code) ? code[0] : null;
  };

  return {
    sample() {
      memory.push(readMemory());
      if (memory.length > SAMPLES_KEPT) memory.shift();
    },
    recordExit(dataDir) {
      try {
        const code = exitCode();
        writeDesktopExit({ pid, noticedAt: new Date().toISOString(), exitCode: code, memory }, dataDir);
        return code === null ? "exit code unknown" : `exit code 0x${code.toString(16)}`;
      } catch (e) {
        return `its end could not be recorded: ${(e as Error).message}`;
      }
    },
  };
}
