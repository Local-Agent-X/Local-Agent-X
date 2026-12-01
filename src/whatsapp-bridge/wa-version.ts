// Which WhatsApp Web version the bridge says it is when it connects.
//
// WhatsApp refuses a client older than it currently accepts, and the refusal
// is a bare 405 "Connection Failure" before any QR code: a new link attempt
// just retries forever. Baileys' fetchLatestBaileysVersion() reads the number
// from Baileys' own repository, which lags WhatsApp by weeks; that lag is what
// stranded pairing on 2026-11-30. fetchLatestWaWebVersion() reads it from
// web.whatsapp.com itself. Both are asked, and the newer answer wins, so one
// source being down or stale never pins the bridge to an old version.

export type WaVersion = [number, number, number];

interface VersionAnswer { version: number[]; isLatest?: boolean }

export interface WaVersionSources {
  fetchLatestWaWebVersion: () => Promise<VersionAnswer>;
  fetchLatestBaileysVersion: () => Promise<VersionAnswer>;
}

function isVersion(v: unknown): v is WaVersion {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
}

function newer(a: WaVersion, b: WaVersion): WaVersion {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? a : b;
  return a;
}

/** The newest version either source reports, or null when neither answers
 *  (Baileys then uses the version it was released with). An answer marked
 *  isLatest: false is Baileys' own fallback, not a reading, and is skipped. */
export async function resolveWaVersion(sources: WaVersionSources): Promise<WaVersion | null> {
  const answers = await Promise.allSettled([sources.fetchLatestWaWebVersion(), sources.fetchLatestBaileysVersion()]);
  let best: WaVersion | null = null;
  for (const a of answers) {
    if (a.status !== "fulfilled" || a.value.isLatest === false || !isVersion(a.value.version)) continue;
    best = best ? newer(best, a.value.version) : a.value.version;
  }
  return best;
}
