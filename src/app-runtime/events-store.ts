import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../util/json-store.js";
import { randomBytes } from "node:crypto";

import { eventsPath } from "./paths.js";
import type { RateLimiter } from "./rate-limiter.js";
import { type AppEvent, MAX_EVENTS_STORED } from "./types.js";
import { readState, writeState } from "./state-store.js";

export function readAppEvents(id: string, since?: number): AppEvent[] {
  const p = eventsPath(id);
  if (!existsSync(p)) return [];
  try {
    const events: AppEvent[] = JSON.parse(readFileSync(p, "utf-8"));
    if (since) return events.filter(e => e.timestamp > since);
    return events;
  } catch { return []; }
}

export function pushEvent(
  id: string,
  event: Omit<AppEvent, "id" | "timestamp" | "consumed">,
  limiter: RateLimiter,
): { event?: AppEvent; error?: string } {
  if (!limiter.check(`event:${id}`)) {
    return { error: "Rate limit exceeded for events" };
  }

  const full: AppEvent = {
    ...event,
    id: `evt_${Date.now()}_${randomBytes(4).toString("hex")}`,
    timestamp: Date.now(),
    consumed: false,
  };
  const events = readAppEvents(id);
  events.push(full);
  const trimmed = events.length > MAX_EVENTS_STORED ? events.slice(-MAX_EVENTS_STORED) : events;
  atomicWriteFileSync(eventsPath(id), JSON.stringify(trimmed, null, 2));

  const state = readState(id);
  if (state) {
    state.metadata.lastUserUpdate = Date.now();
    writeState(id, state);
  }

  return { event: full };
}

export function consumeEvents(id: string, eventIds: string[]): void {
  const events = readAppEvents(id);
  const idSet = new Set(eventIds);
  for (const e of events) {
    if (idSet.has(e.id)) e.consumed = true;
  }
  atomicWriteFileSync(eventsPath(id), JSON.stringify(events, null, 2));
}

export function getUnconsumedEvents(id: string): AppEvent[] {
  return readAppEvents(id).filter(e => !e.consumed);
}
