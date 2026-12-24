// The calendar tools over the real calendar.json in a temp data folder: which
// hours calendar_check_availability offers, and which clashes
// calendar_create_event names. Every time is a local wall-clock time with no
// offset, the way the tools read it, so the cases hold in any time zone.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { calendarSources, registerCalendarSource } from "../calendar/index.js";
import { loadCalendar, overlaps, saveCalendar, type StoredCalendarEvent } from "../calendar/local-store.js";
import { getLaxDir } from "../lax-data-dir.js";
import type { ToolResult } from "../types.js";
import { calendarTools } from "./calendar-tools.js";
import { _clearIdempotencyStoreForTests } from "./idempotency.js";

const DAY = "2027-03-10";
const at = (time: string) => `${DAY}T${time}:00`;

let dir: string;
let disconnect: Array<() => void> = [];
const prevDir = process.env.LAX_DATA_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-calendar-tools-"));
  process.env.LAX_DATA_DIR = dir;
  // The tools write calendar.json here: never outside the OS temp folder.
  const underTemp = relative(tmpdir(), getLaxDir());
  expect(underTemp).not.toBe("");
  expect(underTemp.startsWith("..") || isAbsolute(underTemp)).toBe(false);
  // No connected calendar, so nothing here reads over the network.
  expect(calendarSources().map((s) => s.id)).toEqual(["lax"]);
  _clearIdempotencyStoreForTests();
});

afterEach(() => {
  disconnect.forEach((off) => off());
  disconnect = [];
  _clearIdempotencyStoreForTests();
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

interface Meeting { title: string; start: string; end: string }
const meeting = (title: string, from: string, to: string): Meeting => ({ title, start: at(from), end: at(to) });

/** Put events in LAX's own calendar. */
async function seed(...meetings: Meeting[]): Promise<void> {
  const events: StoredCalendarEvent[] = meetings.map((m, i) => ({
    id: `seed-${i}`, ...m, description: "", attendees: [], location: "",
  }));
  await saveCalendar({ events });
}

/** Connect a second, in-memory calendar holding these events. */
function connectCalendar(...meetings: Meeting[]): void {
  disconnect.push(registerCalendarSource({
    id: "google:made-up",
    kind: "google",
    label: "Work",
    listEvents: async (from, to) => meetings
      .filter((m) => overlaps(m.start, m.end, from, to))
      .map((m, i) => ({ id: `work-${i}`, ...m, sourceId: "google:made-up" })),
  }));
}

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = calendarTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no such calendar tool: ${name}`);
  const result = await tool.execute(args);
  expect(result.isError, result.content).toBeFalsy();
  return result;
}

/** The times a line names, on a 24-hour or a 12-hour clock, as "HH:MM". */
function timesIn(line: string): string[] {
  return [...line.matchAll(/\b(\d{1,2})(?::(\d{2})(?::\d{2})?)?\s*([ap])\.?m\b|\b(\d{1,2}):(\d{2})/gi)].map((m) => {
    const hour = m[3] ? (Number(m[1]) % 12) + (m[3].toLowerCase() === "p" ? 12 : 0) : Number(m[4]);
    return `${String(hour).padStart(2, "0")}:${m[2] ?? m[5] ?? "00"}`;
  });
}

/** The free ranges the user is told about, one per line under the heading, as
 *  "HH:MM-HH:MM" whichever clock the tool writes them in. */
async function freeSlots(durationMinutes: number): Promise<string[]> {
  const { content } = await call("calendar_check_availability", { date: DAY, duration_minutes: durationMinutes });
  if (/^No available/.test(content)) return [];
  const slots = content.split("\n").slice(1).map((line) => timesIn(line).join("-"));
  // An answer with no range in it has to say there is none.
  expect(slots, content).not.toEqual([]);
  return slots;
}

const create = (m: Meeting) => call("calendar_create_event", { ...m });

describe("calendar_check_availability", () => {
  it("offers the whole working day when nothing is on", async () => {
    expect(await freeSlots(30)).toEqual(["09:00-17:00"]);
  });

  it("offers the time before and after a meeting, not the meeting", async () => {
    await seed(meeting("Design review", "11:00", "12:30"));
    expect(await freeSlots(30)).toEqual(["09:00-11:00", "12:30-17:00"]);
  });

  it("offers nothing inside a long meeting that contains a short one", async () => {
    await seed(meeting("Workshop", "09:00", "12:00"), meeting("Quick call", "10:00", "10:30"));
    expect(await freeSlots(30)).toEqual(["12:00-17:00"]);
  });

  it("is free only once the later of two overlapping meetings ends", async () => {
    await seed(meeting("Planning", "09:00", "11:00"), meeting("Interview", "10:00", "12:00"));
    expect(await freeSlots(30)).toEqual(["12:00-17:00"]);
  });

  it("offers a gap exactly as long as asked for, and not one a minute shorter", async () => {
    await seed(meeting("Morning", "09:00", "11:00"), meeting("Rest of the day", "11:30", "17:00"));
    expect(await freeSlots(30)).toEqual(["11:00-11:30"]);
    expect(await freeSlots(31)).toEqual([]);
  });

  it("applies the same limit to the time left at the end of the day", async () => {
    await seed(meeting("Most of the day", "09:00", "16:30"));
    expect(await freeSlots(30)).toEqual(["16:30-17:00"]);
    expect(await freeSlots(31)).toEqual([]);
  });

  it("stays within 9 to 5 around meetings that cross either edge", async () => {
    await seed(meeting("Early start", "08:00", "09:30"), meeting("Late finish", "16:30", "18:00"));
    expect(await freeSlots(30)).toEqual(["09:30-16:30"]);
  });

  it("offers nothing on a day one meeting fills", async () => {
    await seed(meeting("Offsite", "08:00", "18:00"));
    expect(await freeSlots(15)).toEqual([]);
  });

  it("counts a meeting on a connected calendar as busy", async () => {
    await seed(meeting("Local", "09:00", "10:00"));
    connectCalendar(meeting("Work sync", "13:00", "14:00"));
    expect(await freeSlots(30)).toEqual(["10:00-13:00", "14:00-17:00"]);
  });
});

describe("calendar_create_event clash warning", () => {
  const storedTitles = async () => (await loadCalendar()).events.map((e) => e.title);

  it("names the event it overlaps, and still creates the new one", async () => {
    await seed(meeting("Dentist", "10:00", "11:00"));
    const result = await create(meeting("Lunch with Greg", "10:30", "11:30"));
    expect(result.content).toContain("Dentist");
    expect(result.metadata).toMatchObject({ clashes: 1 });
    expect(await storedTitles()).toEqual(["Dentist", "Lunch with Greg"]);
  });

  it("does not call events that only touch a clash", async () => {
    await seed(meeting("Dentist", "10:00", "11:00"), meeting("Standup", "12:00", "12:30"));
    const result = await create(meeting("Errand", "11:00", "12:00"));
    expect(result.content).not.toMatch(/overlap|clash|Dentist|Standup/i);
    expect(result.metadata?.clashes).toBeUndefined();
    expect(await storedTitles()).toContain("Errand");
  });

  it("mentions no clash when nothing is near", async () => {
    await seed(meeting("Dentist", "10:00", "11:00"));
    const result = await create(meeting("Gym", "15:00", "16:00"));
    expect(result.content).not.toMatch(/overlap|clash|Dentist/i);
    expect(result.metadata?.clashes).toBeUndefined();
    expect(await storedTitles()).toContain("Gym");
  });

  it("names a clash on a connected calendar too", async () => {
    connectCalendar(meeting("Board meeting", "14:00", "15:00"));
    const result = await create(meeting("School run", "14:30", "15:30"));
    expect(result.content).toContain("Board meeting");
    // Only the new event is written; the connected calendar is read-only.
    expect(await storedTitles()).toEqual(["School run"]);
  });

  it("names an event with no end when its start falls inside the new one", async () => {
    await seed({ title: "Parcel arrives", start: at("10:30"), end: "" });
    const result = await create(meeting("Deep work", "10:00", "11:00"));
    expect(result.content).toContain("Parcel arrives");
  });
});
