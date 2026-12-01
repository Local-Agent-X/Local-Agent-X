import { describe, expect, it } from "vitest";
import { resolveWaVersion } from "./wa-version.js";

// On 2026-11-30 Baileys' repository said 2.3000.1043857760 while WhatsApp
// itself was at 2.3000.1056643362 and refused the older number with a 405, so
// pairing never produced a QR code. The bridge takes the newer of the two.

const ok = (version: number[]) => async () => ({ version, isLatest: true });
const down = async () => { throw new Error("fetch failed"); };

describe("resolveWaVersion", () => {
  it("takes WhatsApp's own number when Baileys' repository lags it", async () => {
    expect(await resolveWaVersion({
      fetchLatestWaWebVersion: ok([2, 3000, 1056643362]),
      fetchLatestBaileysVersion: ok([2, 3000, 1043857760]),
    })).toEqual([2, 3000, 1056643362]);
  });

  it("takes Baileys' number when it is the newer one", async () => {
    expect(await resolveWaVersion({
      fetchLatestWaWebVersion: ok([2, 3000, 1]),
      fetchLatestBaileysVersion: ok([2, 3001, 0]),
    })).toEqual([2, 3001, 0]);
  });

  it("uses whichever source answers when the other is down", async () => {
    expect(await resolveWaVersion({ fetchLatestWaWebVersion: down, fetchLatestBaileysVersion: ok([2, 3000, 7]) })).toEqual([2, 3000, 7]);
    expect(await resolveWaVersion({ fetchLatestWaWebVersion: ok([2, 3000, 9]), fetchLatestBaileysVersion: down })).toEqual([2, 3000, 9]);
  });

  it("skips Baileys' built-in fallback (isLatest: false) so it never outranks a real reading", async () => {
    expect(await resolveWaVersion({
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 999999999999], isLatest: false }),
      fetchLatestBaileysVersion: ok([2, 3000, 5]),
    })).toEqual([2, 3000, 5]);
  });

  it("returns null when neither source gives a usable version, leaving Baileys its own", async () => {
    expect(await resolveWaVersion({ fetchLatestWaWebVersion: down, fetchLatestBaileysVersion: down })).toBeNull();
    expect(await resolveWaVersion({
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000] }),
      fetchLatestBaileysVersion: async () => ({ version: [2, "x", 1] as unknown as number[] }),
    })).toBeNull();
  });
});
