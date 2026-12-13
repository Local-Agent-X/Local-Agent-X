/**
 * The claim on one worktree's ownership record while a boot sweep adopts it:
 * a lease file published with a hard link, so of two processes reconciling
 * the same worktree exactly one adopts it. A lease whose process is gone is
 * moved aside and taken over; one a live process holds is never broken.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { currentProcessIncarnation } from "../persistence/process-incarnation.js";

export type IncarnationProbe = (pid: number, incarnation: string) => boolean;
export interface RecoveryTestHooks {
  beforeStaleRename?: (claimPath: string) => void;
}

interface ClaimLease {
  pid: number;
  incarnation: string;
  token: string;
  createdAt: string;
}

function validLease(value: unknown): value is ClaimLease {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Number.isInteger(v.pid) && (v.pid as number) > 0
    && typeof v.incarnation === "string" && typeof v.token === "string"
    && typeof v.createdAt === "string";
}

function readLease(path: string): ClaimLease | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return validLease(value) ? value : null;
  } catch { return null; }
}

interface ClaimSnapshot { raw: string; lease: ClaimLease | null }

function readClaimSnapshot(path: string): ClaimSnapshot | null {
  try {
    const raw = readFileSync(path, "utf-8");
    let value: unknown = null;
    try { value = JSON.parse(raw); } catch { /* malformed prior crash claim */ }
    return { raw, lease: validLease(value) ? value : null };
  } catch { return null; }
}

function cleanupOrphanClaimCandidates(path: string): void {
  const prefix = `${basename(path)}.candidate-`;
  const cutoff = Date.now() - 24 * 60 * 60_000;
  try {
    for (const name of readdirSync(dirname(path))) {
      if (!name.startsWith(prefix)) continue;
      const candidate = join(dirname(path), name);
      if (statSync(candidate).mtimeMs < cutoff) try { unlinkSync(candidate); } catch { /* live writer */ }
    }
  } catch { /* candidate cleanup never decides ownership */ }
}

interface ClaimLock {
  owns: () => boolean;
  release: () => void;
}

export function acquireClaimLock(
  recordPath: string, probe: IncarnationProbe, hooks?: RecoveryTestHooks,
): ClaimLock | null {
  const path = recordPath + ".claim";
  const token = randomUUID();
  const lease: ClaimLease = {
    pid: process.pid, incarnation: currentProcessIncarnation(), token,
    createdAt: new Date().toISOString(),
  };
  cleanupOrphanClaimCandidates(path);
  const candidate = `${path}.candidate-${token}`;
  try {
    const fd = openSync(candidate, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(lease));
      fsyncSync(fd);
    } finally { closeSync(fd); }
  } catch { return null; }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      linkSync(candidate, path);
      try { unlinkSync(candidate); } catch { /* published claim remains valid */ }
      const owns = () => readLease(path)?.token === token;
      return { owns, release: () => {
        if (readLease(path)?.token === token) try { unlinkSync(path); } catch { /* newer lease */ }
      } };
    } catch {
      const existing = readClaimSnapshot(path);
      if (existing?.lease && probe(existing.lease.pid, existing.lease.incarnation)) {
        try { unlinkSync(candidate); } catch { /* private candidate */ }
        return null;
      }
      const stale = `${path}.stale-${randomUUID()}`;
      hooks?.beforeStaleRename?.(path);
      try { renameSync(path, stale); } catch { continue; }
      const moved = readClaimSnapshot(stale);
      if (!existing || !moved || existing.raw !== moved.raw) {
        try { renameSync(stale, path); } catch { /* preserve moved claimant lease */ }
        try { unlinkSync(candidate); } catch { /* private candidate */ }
        return null;
      }
      try { unlinkSync(stale); } catch {
        try { unlinkSync(candidate); } catch { /* private candidate */ }
        return null;
      }
    }
  }
  try { unlinkSync(candidate); } catch { /* private candidate */ }
  return null;
}
