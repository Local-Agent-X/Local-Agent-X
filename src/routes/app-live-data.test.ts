/**
 * Changes a phone made on its own copy of an app's values, sent to
 * POST /api/apps/<id>/state/changes with the versions they were based on: the wire
 * shapes the phone builds against, and what must hold whatever order the edits on the
 * phones and the desktop, and the answers that get lost, come in. Against the real
 * registry and its files, in a data folder of its own.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppRegistry as Registry } from "../app-runtime/index.js";
import type { ServerContext } from "../server-context.js";
import { statePath } from "../app-runtime/paths.js";
import { MAX_STATE_SIZE_BYTES } from "../app-runtime/types.js";
import { handleAppRoutes } from "./apps.js";

type Values = Record<string, unknown>;
interface Outcome {
  results: Array<{ actionId: string; status: string }>;
  current: Record<string, { version: string | null; value?: unknown }>;
}
interface StateRead { componentValues: Values; valueVersions: Record<string, string>; metadata: { version: number } }

let dataDir: string;
const dataDirBefore = process.env.LAX_DATA_DIR;
let registry: Registry;
let events: unknown[] = [];
let made = 0;
let clock = Date.now();

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-app-changes-"));
  process.env.LAX_DATA_DIR = dataDir;
  registry = (await import("../app-runtime/index.js")).AppRegistry.getInstance();
});
afterAll(() => {
  if (dataDirBefore === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = dataDirBefore;
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  events = [];
  // Two seconds a look at the clock: the 60-a-minute limit is not what these are about.
  vi.spyOn(Date, "now").mockImplementation(() => (clock += 2000));
});
afterEach(() => { vi.restoreAllMocks(); });

function newApp(values: Values = {}): string {
  const id = `changes-${++made}`;
  const { error } = registry.create({
    id, name: id, description: "", components: [], dataBindings: [], actions: [], events: [], layout: { type: "stack" }, status: "active",
    permissions: { owner: "user", visibility: "team", allowedAgents: [], accessLevels: {} }, version: 1, createdAt: 1, updatedAt: 1,
  });
  if (error) throw new Error(error);
  if (Object.keys(values).length > 0) registry.updateComponentValues(id, values, "agent");
  return id;
}

async function call<T>(method: string, path: string, body: unknown = {}): Promise<{ status: number; json: T }> {
  const cap = { status: 0, body: "" };
  const req = Object.assign(Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]), { headers: {}, method }) as unknown as IncomingMessage;
  const res = {
    setHeader: () => {}, writeHead: (status: number) => { cap.status = status; }, end: (chunk?: string) => { cap.body += chunk ?? ""; },
  } as unknown as ServerResponse;
  const ctx = {
    appRegistry: registry, config: { workspace: dataDir, port: 7007 }, broadcastAll: (m: unknown) => { events.push(m); },
  } as unknown as ServerContext;
  await handleAppRoutes(method, new URL(`http://test${path}`), req, res, ctx, "user");
  return { status: cap.status, json: JSON.parse(cap.body) as T };
}
const read = async (id: string) => (await call<StateRead>("GET", `/api/apps/${id}/state`)).json;
const send = (id: string, changes: unknown) => call<Outcome>("POST", `/api/apps/${id}/state/changes`, { changes });

describe("changes that name the version they were based on", () => {
  it("applies one based on the current version, and returns the new one", async () => {
    const id = newApp({ note: "a", other: 1 });
    const before = await read(id);
    const { status, json } = await send(id, [{ actionId: "p1", values: { note: "b" }, base: { note: before.valueVersions.note } }]);
    const after = await read(id);
    expect(status).toBe(200);
    expect(json).toEqual({ results: [{ actionId: "p1", status: "applied" }], current: { note: { version: after.valueVersions.note } } });
    expect(after.componentValues).toEqual({ note: "b", other: 1 });
    expect(after.valueVersions.note).not.toBe(before.valueVersions.note);
    expect(after.valueVersions.other).toBe(before.valueVersions.other);
    expect(events).toEqual([{ type: "app:state", appId: id }]);
  });

  it("refuses one based on an old version, whole, with the current value and version", async () => {
    const id = newApp({ note: "a", other: 1 });
    const base = (await read(id)).valueVersions;
    registry.updateComponentValues(id, { note: "newer on the desktop" }, "agent");
    const { status, json } = await send(id, [{ actionId: "p1", values: { note: "b", other: 2 }, base }]);
    const after = await read(id);
    expect(status).toBe(200);
    expect(json.results).toEqual([{ actionId: "p1", status: "conflict" }]);
    expect(json.current).toEqual({
      note: { version: after.valueVersions.note, value: "newer on the desktop" }, other: { version: base.other, value: 1 },
    });
    expect(after.componentValues).toEqual({ note: "newer on the desktop", other: 1 });
    expect(events).toEqual([]);
    // Refused is not applied: the same id goes through on the version it was just told.
    const again = await send(id, [{ actionId: "p1", values: { note: "b" }, base: { note: json.current.note.version } }]);
    expect(again.json.results[0].status).toBe("applied");
  });

  it("answers each of a batch: an edit of another value is not held up by a refused one", async () => {
    const id = newApp({ a: 1, b: 1 });
    const { valueVersions: v } = await read(id);
    registry.updateComponentValues(id, { a: 5 }, "agent");
    const { json } = await send(id, [
      { actionId: "x", values: { a: 2 }, base: { a: v.a } },
      { actionId: "y", values: { b: 2 }, base: { b: v.b } },
      { actionId: "z", values: { b: 3 }, base: { b: v.b } }, // made on top of y, on the phone
      { actionId: "n", values: { c: 1 }, base: { c: null } },
    ]);
    expect(json.results.map((r) => r.status)).toEqual(["conflict", "applied", "applied", "applied"]);
    expect((await read(id)).componentValues).toEqual({ a: 5, b: 3, c: 1 });
    expect(events).toHaveLength(1);
  });

  it("applies one sent again once, and never over what the desktop did since", async () => {
    const id = newApp({ a: 1 });
    const change = { actionId: "x", values: { a: 2 }, base: { a: (await read(id)).valueVersions.a } };
    await send(id, [change]);
    // The answer was lost: it is sent again, now with the edit made on top of it.
    const both = await send(id, [change, { ...change, actionId: "y", values: { a: 3 } }]);
    expect(both.json.results.map((r) => r.status)).toEqual(["duplicate", "applied"]);
    registry.updateComponentValues(id, { a: 9 }, "agent");
    const late = await send(id, [change, { ...change, actionId: "z", values: { a: 4 } }]);
    expect(late.json.results.map((r) => r.status)).toEqual(["duplicate", "conflict"]);
    expect(late.json.current.a).toMatchObject({ value: 9 });
    expect((await read(id)).componentValues.a).toBe(9);
  });

  it("tells a value that is gone, and one that came where there was none", async () => {
    const id = newApp({ a: 1 });
    const { valueVersions: v, ...state } = await read(id);
    writeFileSync(statePath(id), JSON.stringify({ ...state, componentValues: { b: 1 } }));
    const { json } = await send(id, [
      { actionId: "x", values: { a: 2 }, base: { a: v.a } }, { actionId: "y", values: { b: 2 }, base: { b: null } },
    ]);
    expect(json.results.map((r) => r.status)).toEqual(["conflict", "conflict"]);
    expect(json.current).toEqual({ a: { version: null }, b: { version: expect.any(String) as string, value: 1 } });
  });

  it("gives state saved before there were versions a version, the same after a restore", async () => {
    const id = newApp();
    const old = { componentValues: { a: [1, { b: 2 }] }, actionQueue: [], metadata: { lastAgentUpdate: 0, lastUserUpdate: 0, version: 7 } };
    writeFileSync(statePath(id), JSON.stringify(old));
    const version = (await read(id)).valueVersions.a;
    expect((await send(id, [{ actionId: "x", values: { a: 2 }, base: { a: version } }])).json.results[0].status).toBe("applied");
    const later = (await read(id)).valueVersions.a;
    writeFileSync(statePath(id), JSON.stringify(old));
    expect((await read(id)).valueVersions.a).toBe(version);
    expect((await send(id, [{ actionId: "y", values: { a: 3 }, base: { a: later } }])).json.results[0].status).toBe("conflict");
  });

  it("says which change does not fit, and never calls it applied", async () => {
    const id = newApp();
    const { json } = await send(id, [
      { actionId: "big", values: { a: "x".repeat(MAX_STATE_SIZE_BYTES) }, base: { a: null } },
      { actionId: "small", values: { b: 1 }, base: { b: null } },
    ]);
    expect(json.results.map((r) => r.status)).toEqual(["too_large", "applied"]);
    expect((await read(id)).componentValues).toEqual({ b: 1 });
  });

  it("refuses a request that leaves out what it was based on, and changes nothing", async () => {
    const id = newApp({ a: 1 });
    const good = { actionId: "x", values: { b: 2 }, base: { b: null } };
    for (const changes of [undefined, [], [good, { actionId: "y", values: { a: 2 }, base: {} }], [good, { values: {}, base: {} }], [null], Array(101).fill(good)]) {
      expect((await send(id, changes)).status).toBe(400);
    }
    expect((await send("no-such-app", [good])).status).toBe(404);
    expect((await read(id)).componentValues).toEqual({ a: 1 });
  });

  it("refuses a change that uses a reserved key at any depth, and says so, without holding up the rest", async () => {
    const id = newApp({ a: 1 });
    const version = (await read(id)).valueVersions.a;
    const { status, json } = await call<Outcome>("POST", `/api/apps/${id}/state/changes`, `{"changes":[
      {"actionId":"top","values":{"__proto__":{"x":1},"a":2},"base":{"__proto__":null,"a":"${version}"}},
      {"actionId":"deep","values":{"b":[{"constructor":1}]},"base":{"b":null}},
      {"actionId":"good","values":{"c":3},"base":{"c":null}}]}`);
    expect(status).toBe(200);
    expect(json.results).toEqual([{ actionId: "top", status: "reserved_key" }, { actionId: "deep", status: "reserved_key" }, { actionId: "good", status: "applied" }]);
    expect(json.current).toEqual({ a: { version, value: 1 }, b: { version: null }, c: { version: expect.any(String) } });
    expect((await read(id)).componentValues).toEqual({ a: 1, c: 3 });
  });

  it("takes a change to an app whose saved state holds no values at all", async () => {
    const id = newApp();
    writeFileSync(statePath(id), JSON.stringify({ actionQueue: [], metadata: { lastAgentUpdate: 0, lastUserUpdate: 0, version: 1 } }));
    expect((await send(id, [{ actionId: "x", values: { a: 1 }, base: { a: "gone" } }])).json).toEqual({ results: [{ actionId: "x", status: "conflict" }], current: { a: { version: null } } });
    expect((await send(id, [{ actionId: "x", values: { a: 1 }, base: { a: null } }])).json.results[0].status).toBe("applied");
  });

  it("puts back what a change that does not fit had replaced", async () => {
    const id = newApp({ a: 1 });
    const { a } = (await read(id)).valueVersions;
    const { json } = await send(id, [
      { actionId: "big", values: { a: "x".repeat(MAX_STATE_SIZE_BYTES), b: 1 }, base: { a, b: null } },
      { actionId: "small", values: { c: 1 }, base: { c: null } },
    ]);
    expect(json.current).toEqual({ a: { version: a, value: 1 }, b: { version: null }, c: { version: expect.any(String) } });
    expect((await read(id)).componentValues).toEqual({ a: 1, c: 1 });
  });

  it("counts a request once against the limit, and says so when it is over it", async () => {
    const id = newApp();
    vi.spyOn(Date, "now").mockReturnValue(clock += 120_000);
    const changes = (n: number) => Array.from({ length: 100 }, (_, i) => ({ actionId: `${n}-${i}`, values: { [`k${n}-${i}`]: i }, base: { [`k${n}-${i}`]: null } }));
    expect((await send(id, changes(0))).json.results.every((r) => r.status === "applied")).toBe(true);
    for (let n = 1; n < 60; n++) expect((await send(id, changes(0))).status).toBe(200);
    expect((await send(id, changes(1))).status).toBe(429);
  });

  it("leaves the write that names no version as it was", async () => {
    const id = newApp({ a: 1 });
    registry.updateComponentValues(id, { a: 9 }, "agent");
    expect(await call("POST", `/api/apps/${id}/state`, { values: { a: 2 }, actionId: "old-phone" })).toEqual({ status: 200, json: { ok: true, duplicate: false } });
    expect((await read(id)).componentValues.a).toBe(2);
  });
});

// ── any order ──

/** A small seeded generator, so a failure names the run that shows it. */
function seeded(seed: number): (below: number) => number {
  let s = seed * 2654435761 >>> 0;
  return (below) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

interface Queued { actionId: string; values: Values; base: Record<string, string | null> }
type Link = "up" | "request lost" | "answer lost";

/** A phone: the desktop's values as it last read them, its own edits on top, and every
 *  value its user has had in front of them. */
class Phone {
  values: Values = {};
  versions: Record<string, string | null> = {};
  queue: Queued[] = [];
  readonly seen = new Set<string>();
  private edits = 0;
  constructor(readonly name: string, readonly app: string, private readonly versioned: boolean) {}

  private saw(key: string, value: unknown): void { this.seen.add(`${key}=${JSON.stringify(value)}`); }
  hasSeen(key: string, value: unknown): boolean { return this.seen.has(`${key}=${JSON.stringify(value)}`); }

  edit(values: Values): void {
    const base = Object.fromEntries(Object.keys(values).map((k) => [k, this.versions[k] ?? null]));
    this.queue.push({ actionId: `${this.name}-${++this.edits}`, values, base });
    Object.assign(this.values, values);
    for (const [k, v] of Object.entries(values)) this.saw(k, v);
  }

  private show(desktop: Values): void {
    this.values = Object.assign({}, desktop, ...this.queue.map((q) => q.values)) as Values;
  }

  async pull(): Promise<void> {
    const state = await read(this.app);
    this.versions = state.valueVersions;
    for (const [k, v] of Object.entries(state.componentValues)) this.saw(k, v);
    this.show(state.componentValues);
  }

  /** Send what waits. A refused edit is given up, or made again on what the desktop has. */
  async sync(link: Link, keepMine: () => boolean): Promise<void> {
    if (this.queue.length === 0 || link === "request lost") return;
    if (!this.versioned) {
      for (const { actionId, values } of this.queue) await call("POST", `/api/apps/${this.app}/state`, { values, actionId });
      if (link === "up") this.queue = [];
      return;
    }
    const { json } = await send(this.app, this.queue);
    if (link === "answer lost") return;
    const status = new Map(json.results.map((r) => [r.actionId, r.status]));
    for (const [k, now] of Object.entries(json.current)) {
      this.versions[k] = now.version;
      if ("value" in now) { this.saw(k, now.value); this.values[k] = now.value; }
    }
    this.queue = this.queue.filter((q) => status.get(q.actionId) === "conflict" && keepMine())
      .map((q) => ({ ...q, base: Object.fromEntries(Object.keys(q.values).map((k) => [k, json.current[k].version])) }));
    for (const q of this.queue) Object.assign(this.values, q.values);
  }
}

/** One run of edits on two phones and the desktop in a random order. Returns the values a
 *  phone replaced on the desktop without its user ever having had them in front of them. */
async function run(seed: number, versioned: boolean): Promise<string[]> {
  const pick = seeded(seed);
  const app = newApp({ a: "a0", b: "b0" });
  const backup = `${statePath(app)}.backup`;
  const phones = [new Phone("p", app, versioned), new Phone("q", app, versioned)];
  const lost: string[] = [];
  let fresh = 0;
  const someValues = (): Values => Object.fromEntries(
    // Now and then a value that was there before.
    Array.from({ length: 1 + pick(2) }, () => { const key = "abc"[pick(3)]; return [key, pick(5) === 0 ? `${key}0` : `${key}${++fresh}`]; }),
  );
  const sync = async (phone: Phone, link: Link): Promise<void> => {
    const before = (await read(app)).componentValues;
    // Seen before this request: what its answer brings does not count.
    const unseen = Object.entries(before).filter(([k, v]) => !phone.hasSeen(k, v));
    await phone.sync(link, () => pick(2) === 0);
    const after = (await read(app)).componentValues;
    for (const [k, v] of unseen) if (after[k] !== v) lost.push(`seed ${seed}: ${phone.name} replaced ${k}=${String(v)}`);
  };
  for (const phone of phones) await phone.pull();
  for (let step = 0; step < 40; step++) {
    const phone = phones[pick(2)];
    const what = pick(12);
    if (what < 3) registry.updateComponentValues(app, someValues(), "agent");
    else if (what < 7) phone.edit(someValues());
    else if (what < 10) await sync(phone, (["up", "up", "request lost", "answer lost"] as const)[pick(4)]);
    else if (what < 11) await phone.pull();
    else if (pick(2) === 0 || !existsSync(backup)) copyFileSync(statePath(app), backup);
    else copyFileSync(backup, statePath(app));
  }
  for (const phone of phones) while (phone.queue.length > 0) await sync(phone, "up");
  for (const phone of phones) await phone.pull();
  const desktop = (JSON.parse(readFileSync(statePath(app), "utf-8")) as StateRead).componentValues;
  for (const phone of phones) expect(phone.values, `seed ${seed}: ${phone.name} and the desktop`).toEqual(desktop);
  return lost;
}

describe("edits on two phones and the desktop in any order, with answers lost and backups restored", () => {
  const seeds = Array.from({ length: 60 }, (_, i) => i + 1);

  it("never replace a value the phone had not seen, and end the same everywhere", async () => {
    const lost: string[] = [];
    for (const seed of seeds) lost.push(...(await run(seed, true)));
    expect(lost).toEqual([]);
  }, 120_000);

  it("do lose values when sent without versions, so the run above can tell", async () => {
    const lost: string[] = [];
    for (const seed of seeds.slice(0, 10)) lost.push(...(await run(seed, false)));
    expect(lost.length).toBeGreaterThan(0);
  }, 60_000);
});
