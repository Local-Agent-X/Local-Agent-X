/**
 * The emulator settings a scenario may need changed, and putting them back:
 * the clock and time zone ("check in, then the next day…", "the phone moves to
 * another time zone"), the screen size ("on a small phone"), and closing and
 * reopening the app with its data kept. All through `adb shell` as the shell
 * user, no root: `cmd alarm` sets the clock and zone, `wm` the screen.
 *
 * Without these the judge skipped every step that moved time, and three of
 * habit-tracker-android's scenarios failed on steps never taken; asked to
 * reopen the app, the planner pressed Home and wandered into the emulator's
 * Settings (2026-12-07).
 */

import type { DeviceBaseline } from "./types.js";

export type Shell = (args: string[]) => Promise<string>;

export async function readBaseline(shell: Shell): Promise<DeviceBaseline> {
  const zone = (await shell(["getprop", "persist.sys.timezone"])).trim();
  const screen = /Override size:\s*(\d+x\d+)/.exec(await shell(["wm", "size"]))?.[1] ?? "";
  return { zone, screen };
}

/** The real time, the starting zone and screen, automatic time on again. */
export async function restoreDevice(shell: Shell, base: DeviceBaseline, now: number = Date.now()): Promise<void> {
  await shell(["cmd", "alarm", "set-time", String(now)]);
  await shell(["cmd", "time_detector", "set_auto_detection_enabled", "true"]);
  if (base.zone) await shell(["cmd", "alarm", "set-timezone", base.zone]);
  await shell(base.screen ? ["wm", "size", base.screen] : ["wm", "size", "reset"]);
}

async function deviceNow(shell: Shell): Promise<number> {
  const secs = Number((await shell(["date", "+%s"])).trim());
  if (!Number.isFinite(secs) || secs <= 0) throw new Error("could not read the emulator's clock");
  return secs * 1000;
}

async function setClock(shell: Shell, ms: number): Promise<void> {
  await shell(["cmd", "time_detector", "set_auto_detection_enabled", "false"]);
  await shell(["cmd", "alarm", "set-time", String(Math.round(ms))]);
}

/** The device's offset from UTC at a moment, in minutes ("+0530" → 330). */
async function zoneOffsetMinutes(shell: Shell): Promise<number> {
  const m = /^([+-])(\d\d)(\d\d)$/.exec((await shell(["date", "+%z"])).trim());
  if (!m) throw new Error("could not read the emulator's time zone offset");
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

const UNIT_MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };

/**
 * One device change a planner asked for, as `navigate` values:
 *   "advance 1 day" / "advance 3 hours" / "advance 90 minutes"
 *   "date 2026-12-08 23:58" (the phone's local time; the time may be left out)
 *   "timezone Asia/Tokyo"
 *   "screen 360x640" (in dp, the size a phone is described by)
 * Returns what was done, or null when the value is none of these.
 */
export async function changeDevice(shell: Shell, value: string): Promise<string | null> {
  const v = value.trim();
  const advance = /^advance\s+(\d+)\s*(minute|hour|day)s?$/i.exec(v);
  if (advance) {
    await setClock(shell, (await deviceNow(shell)) + Number(advance[1]) * UNIT_MS[advance[2].toLowerCase()]);
    return `moved the phone's clock forward ${advance[1]} ${advance[2].toLowerCase()}(s)`;
  }
  const date = /^date\s+(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d))?$/i.exec(v);
  if (date) {
    const [, y, mo, d, h = "12", mi = "00"] = date;
    const asUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
    await setClock(shell, asUtc - (await zoneOffsetMinutes(shell)) * 60_000);
    return `set the phone's clock to ${y}-${mo}-${d} ${h}:${mi} local time`;
  }
  const zone = /^time\s*zone\s+([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)$/i.exec(v);
  if (zone) {
    await shell(["cmd", "alarm", "set-timezone", zone[1]]);
    return `set the phone's time zone to ${zone[1]}`;
  }
  const screen = /^screen\s+(\d{3,4})\s*x\s*(\d{3,4})$/i.exec(v);
  if (screen) {
    const said = await shell(["wm", "density"]);
    const density = Number((/Override density:\s*(\d+)/.exec(said) ?? /Physical density:\s*(\d+)/.exec(said))?.[1] ?? 160);
    const px = (dp: string) => Math.round((Number(dp) * density) / 160);
    await shell(["wm", "size", `${px(screen[1])}x${px(screen[2])}`]);
    return `set the screen to ${screen[1]}x${screen[2]} dp`;
  }
  return null;
}
