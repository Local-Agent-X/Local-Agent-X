// The right panel's Android tab (public/js/android-tab.js): it shows the
// device an agent is driving, keeps that device's feed alive while it is open,
// and opens itself the first time the agent of the chat on screen uses the
// `android` tool. Before, the agent drove a phone or a pop-up emulator and the
// tab built for watching it stayed closed and empty (2026-11-26).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../public/js/android-tab.js"), "utf8");
const apiSrc = readFileSync(join(here, "../public/js/shared-api.js"), "utf8");
const viewSrc = readFileSync(join(here, "../public/js/android-view-client.js"), "utf8");

type Device = { serial: string; state: string; model?: string; heldBy?: { sessionId: string; title: string } };
type Tab = {
  onTabShown(): void; onTabHidden(): void; refresh(): Promise<void>;
  start(): Promise<void>; key(name: string): void; input(action: string, args?: Record<string, unknown>): void;
};
type ChatEvent = { type: string; toolName?: string };
type Reply = { status: number; body: unknown };

const TOKEN = "app-token";

// The fake server answers as the real one does (src/server/request-auth.ts):
// a request without the app's token is a 401, whatever the route.
function load(
  devices: Device[],
  chat: { id: string } | null = { id: "chat-a" },
  routes: Record<string, (body: unknown) => Reply | Promise<Reply>> = {},
) {
  const fetched: string[] = [];
  const posted: Array<{ url: string; body: unknown }> = [];
  const switched: string[] = [];
  let onEvent: (sessionId: string, entry: unknown, ev: ChatEvent | null) => void = () => {};
  let shownSerial: (() => string | null) | undefined;
  const elements = new Map<string, { textContent?: string; disabled?: boolean }>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, {});
    return elements.get(id)!;
  };
  const page = {
    window: { ChatStreamStore: { subscribeAll: (cb: typeof onEvent) => { onEvent = cb; } } } as { laxAndroidTab?: Tab; ChatStreamStore: unknown },
    ChatStreamStore: { subscribeAll: (cb: typeof onEvent) => { onEvent = cb; } },
    document: { getElementById: element },
    AUTH_TOKEN: TOKEN,
    API: "",
    fetch: async (url: string, opts: { headers?: Record<string, string>; body?: string } = {}) => {
      fetched.push(url);
      const body = opts.body ? JSON.parse(opts.body) : undefined;
      if (body !== undefined) posted.push({ url, body });
      const reply: Reply = opts.headers?.Authorization !== `Bearer ${TOKEN}`
        ? { status: 401, body: { error: "Unauthorized" } }
        : routes[url.split("?")[0]] ? await routes[url.split("?")[0]](body) : { status: 200, body: { devices } };
      return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
    },
    setInterval: () => 1,
    clearInterval: () => {},
    encodeURIComponent,
    activeChat: chat,
    agentFeedsOpen: false,
    sidePanelTab: "agents",
    toggleAgentFeeds() { page.agentFeedsOpen = !page.agentFeedsOpen; },
    switchSidePanelTab(tab: string) { page.sidePanelTab = tab; switched.push(tab); },
    attachAndroidView(_canvas: unknown, serial: () => string | null, send?: unknown) { shownSerial = serial; viewSend = send; return () => {}; },
  };
  let viewSend: unknown;
  // eslint-disable-next-line no-new-func
  new Function("page", `with (page) {\n${apiSrc}\n${src}\n}`)(page);
  return {
    page, fetched, posted, switched, element,
    viewSend: () => viewSend,
    tab: page.window.laxAndroidTab!,
    emit: (sessionId: string, ev: ChatEvent | null) => onEvent(sessionId, {}, ev),
    shownSerial: () => shownSerial?.() ?? null,
  };
}

const PHONE: Device = { serial: "R3GLA04C0JK", state: "device", model: "SM_S948U1" };
const EMULATOR: Device = { serial: "emulator-5554", state: "device" };

describe("which device the tab shows", () => {
  it("the one an agent is driving, over one that is merely connected", async () => {
    const t = load([EMULATOR, { ...PHONE, heldBy: { sessionId: "chat-a", title: "Label Check" } }]);
    t.tab.onTabShown();
    await t.tab.refresh();
    expect(t.shownSerial()).toBe("R3GLA04C0JK");
    expect(t.element("android-status").textContent).toContain("this chat’s agent is using it");
  });

  it("the first connected device when no agent has one", async () => {
    const t = load([{ serial: "offline-1", state: "offline" }, EMULATOR, PHONE]);
    await t.tab.refresh();
    expect(t.element("android-status").textContent).toContain("emulator-5554");
  });

  it("asks for that device's feed at once, then with every poll", async () => {
    const t = load([PHONE]);
    await t.tab.refresh();
    expect(t.fetched).toEqual(["/api/android/devices", "/api/android/devices?view=R3GLA04C0JK"]);
    await t.tab.refresh();
    expect(t.fetched.slice(2)).toEqual(["/api/android/devices?view=R3GLA04C0JK"]);
  });

  it("offers Stop for an emulator and not for a phone", async () => {
    const phone = load([PHONE]);
    await phone.tab.refresh();
    expect(phone.element("android-stop-btn").disabled).toBe(true);
    const emulator = load([EMULATOR]);
    await emulator.tab.refresh();
    expect(emulator.element("android-stop-btn").disabled).toBe(false);
    expect(emulator.element("android-start-btn").disabled).toBe(true);
  });

  it("says so when nothing is connected", async () => {
    const t = load([]);
    await t.tab.refresh();
    expect(t.element("android-status").textContent).toBe("No device connected.");
    expect(t.element("android-start-btn").disabled).toBe(false);
  });

  // A phone whose USB link kept dropping read as "No device connected" while
  // the owner looked at it plugged in (2026-11-26).
  it("names a phone that dropped off, and when", async () => {
    const devices: Device[] = [PHONE];
    const t = load(devices);
    await t.tab.refresh();
    devices.length = 0;
    await t.tab.refresh();
    const said = t.element("android-status").textContent ?? "";
    expect(said).toMatch(/^SM-S948U1 \(R3GLA04C0JK\) dropped off at .+\. Check the cable/);
  });

  it("says what to do with a phone that is plugged in but not usable", async () => {
    const waiting = load([{ ...PHONE, state: "unauthorized" }]);
    await waiting.tab.refresh();
    expect(waiting.element("android-status").textContent).toContain("has not allowed USB debugging: unlock it and tap Allow");
    const stuck = load([{ ...PHONE, state: "offline" }]);
    await stuck.tab.refresh();
    expect(stuck.element("android-status").textContent).toContain("not answering: unplug it and plug it back in");
  });

  it("an emulator that was stopped is not reported as dropped", async () => {
    const devices: Device[] = [EMULATOR];
    const t = load(devices);
    await t.tab.refresh();
    devices.length = 0;
    await t.tab.refresh();
    expect(t.element("android-status").textContent).toBe("No device connected.");
  });
});

// The tab used a bare fetch: every route answered 401, and the header read
// "No device connected." over a phone it was mirroring (2026-12-03).
describe("the tab speaks to the server with the app's token", () => {
  it("names the phone it is mirroring", async () => {
    const t = load([{ serial: "R5CX533P76L", state: "device", model: "SM_S928U1" }]);
    t.tab.onTabShown();
    await t.tab.refresh();
    expect(t.element("android-status").textContent).toBe("R5CX533P76L (SM_S928U1)");
    expect(t.shownSerial()).toBe("R5CX533P76L");
  });

  it("a refused status check says so, not that nothing is connected", async () => {
    const t = load([PHONE], { id: "chat-a" }, { "/api/android/devices": () => ({ status: 403, body: { error: "Forbidden for this role" } }) });
    await t.tab.refresh();
    expect(t.element("android-status").textContent).toBe("Status check failed: Forbidden for this role");
  });
});

describe("Start Emulator", () => {
  it("asks the server to start one, holds Start while it boots, then shows the new device", async () => {
    const devices: Device[] = [];
    let boot!: () => void;
    const t = load(devices, { id: "chat-a" }, {
      "/api/android/emulator/start": () => new Promise<Reply>((resolve) => {
        boot = () => { devices.push(EMULATOR); resolve({ status: 200, body: { ok: true, message: "booted" } }); };
      }),
    });
    t.tab.onTabShown();
    const started = t.tab.start();
    await t.tab.refresh(); // the poll while it boots
    expect(t.element("android-status").textContent).toContain("Starting emulator");
    expect(t.element("android-start-btn").disabled).toBe(true);
    boot();
    await started;
    expect(t.posted).toContainEqual({ url: "/api/android/emulator/start", body: {} });
    expect(t.element("android-status").textContent).toBe("emulator-5554");
    expect(t.shownSerial()).toBe("emulator-5554");
    expect(t.element("android-start-btn").disabled).toBe(true);
  });

  it("says why it could not, and offers Start again", async () => {
    const t = load([], { id: "chat-a" }, {
      "/api/android/emulator/start": () => ({ status: 500, body: { ok: false, error: 'AVD "lax_default" not found.' } }),
    });
    await t.tab.start();
    expect(t.element("android-status").textContent).toBe('Failed to start: AVD "lax_default" not found.');
    expect(t.element("android-start-btn").disabled).toBe(false);
  });
});

describe("a hand on the mirrored screen", () => {
  it("the canvas is given a way to send input, and it reaches the device shown", async () => {
    const t = load([PHONE]);
    t.tab.onTabShown();
    await t.tab.refresh();
    const send = t.viewSend() as (action: string, args: Record<string, unknown>) => void;
    expect(typeof send).toBe("function");
    send("tap", { x: 540, y: 1200 });
    t.tab.key("back");
    await new Promise((r) => setTimeout(r, 0));
    expect(t.posted.filter((p) => p.url === "/api/android/input").map((p) => p.body)).toEqual([
      { action: "tap", device: "R3GLA04C0JK", x: 540, y: 1200 },
      { action: "key_event", device: "R3GLA04C0JK", key: "back" },
    ]);
  });

  it("goes nowhere while no device is shown", async () => {
    const t = load([]);
    await t.tab.refresh();
    t.tab.input("tap", { x: 1, y: 1 });
    expect(t.posted).toEqual([]);
  });
});

describe("the tab opens itself when the chat's agent uses the android tool", () => {
  const use: ChatEvent = { type: "tool_start", toolName: "android" };

  it("opens a closed panel on the Android tab", () => {
    const t = load([PHONE]);
    t.emit("chat-a", use);
    expect(t.page.agentFeedsOpen).toBe(true);
    expect(t.switched).toEqual(["android"]);
  });

  it("once per chat: a user who closed it is not overruled by the next tap", () => {
    const t = load([PHONE]);
    t.emit("chat-a", use);
    t.page.sidePanelTab = "agents";
    t.emit("chat-a", use);
    expect(t.switched).toEqual(["android"]);
  });

  it("not for another chat's agent, another tool, or an event that is not a tool starting", () => {
    const t = load([PHONE]);
    t.emit("chat-b", use);
    t.emit("chat-a", { type: "tool_start", toolName: "browser" });
    t.emit("chat-a", { type: "tool_end", toolName: "android" });
    t.emit("chat-a", null);
    expect(t.switched).toEqual([]);
    expect(t.page.agentFeedsOpen).toBe(false);
  });

  it("leaves an open panel open and only turns it", () => {
    const t = load([PHONE]);
    t.page.agentFeedsOpen = true;
    t.emit("chat-a", use);
    expect(t.page.agentFeedsOpen).toBe(true);
    expect(t.switched).toEqual(["android"]);
  });
});

describe("the canvas (android-view-client.js)", () => {
  function attach(serial: (() => string | null) | string | undefined) {
    let onFrame: (frame: { viewId: string; pngBase64: string }) => void = () => {};
    const drawn: string[] = [];
    class FakeImage { onload: (() => void) | null = null; set src(v: string) { drawn.push(v); } }
    const page = {
      window: { desktop: { android: { onFrame: (cb: typeof onFrame) => { onFrame = cb; } } } },
      Image: FakeImage,
    };
    // eslint-disable-next-line no-new-func
    const attachAndroidView = new Function("page", `with (page) {\n${viewSrc}\nreturn attachAndroidView;\n}`)(page);
    attachAndroidView({ getContext: () => ({ drawImage() {} }) }, serial);
    return { frame: (viewId: string) => onFrame({ viewId, pngBase64: viewId }), drawn };
  }

  it("draws only the device the tab is showing, as that changes", () => {
    let showing: string | null = "R3GLA04C0JK";
    const v = attach(() => showing);
    v.frame("emulator-5554");
    v.frame("R3GLA04C0JK");
    showing = "emulator-5554";
    v.frame("emulator-5554");
    expect(v.drawn).toEqual(["data:image/png;base64,R3GLA04C0JK", "data:image/png;base64,emulator-5554"]);
  });

  // The canvas drew the phone and nothing else: a click on it went nowhere
  // (2026-12-03). It is drawn at the device's size (1080x2340 here) and shown
  // at half that, 540x1170, at (100, 50) on screen.
  function touchable() {
    const handlers: Record<string, (e: Record<string, unknown>) => void> = {};
    const sent: Array<[string, Record<string, unknown>]> = [];
    const canvas = {
      width: 1080, height: 2340, tabIndex: -1, style: {} as Record<string, string>,
      getContext: () => ({ drawImage() {} }),
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 540, height: 1170 }),
      addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) => { handlers[type] = fn; },
      removeEventListener: (type: string) => { delete handlers[type]; },
      focus() {},
    };
    const page = { window: { desktop: { android: { onFrame() {} } } }, Image: class { onload = null; } };
    // eslint-disable-next-line no-new-func
    const attachAndroidView = new Function("page", `with (page) {\n${viewSrc}\nreturn attachAndroidView;\n}`)(page);
    const detach = attachAndroidView(canvas, "R5CX533P76L", (action: string, args: Record<string, unknown>) => sent.push([action, args]));
    const fire = (type: string, e: Record<string, unknown>) => handlers[type]?.({ preventDefault() {}, ...e });
    return { canvas, sent, fire, detach };
  }

  it("a click taps the device pixel under it", () => {
    const v = touchable();
    v.fire("pointerdown", { clientX: 370, clientY: 650 });
    v.fire("pointerup", { clientX: 372, clientY: 651 });
    expect(v.sent).toEqual([["tap", { x: 540, y: 1200 }]]);
    expect(v.canvas.tabIndex).toBe(0);
  });

  it("a drag swipes from where it started to where it let go", () => {
    const v = touchable();
    v.fire("pointerdown", { clientX: 370, clientY: 1000 });
    v.fire("pointerup", { clientX: 370, clientY: 300 });
    expect(v.sent).toHaveLength(1);
    const [action, args] = v.sent[0];
    expect(action).toBe("swipe");
    expect(args).toMatchObject({ x: 540, y: 1900, x2: 540, y2: 500 });
  });

  it("the wheel scrolls: down moves the finger up", () => {
    const v = touchable();
    v.fire("wheel", { clientX: 370, clientY: 650, deltaY: 100 });
    expect(v.sent[0]).toEqual(["swipe", { x: 540, y: 1200, x2: 540, y2: 615, duration_ms: 200 }]);
  });

  it("typing types a word in one call, and Enter, Backspace and Escape are device keys", async () => {
    const v = touchable();
    for (const key of ["W", "a", "t", "e", "r"]) v.fire("keydown", { key });
    v.fire("keydown", { key: "Enter" });
    v.fire("keydown", { key: "Backspace" });
    v.fire("keydown", { key: "Escape" });
    v.fire("keydown", { key: "c", ctrlKey: true });
    expect(v.sent).toEqual([
      ["type_text", { text: "Water" }],
      ["key_event", { key: "enter" }],
      ["key_event", { key: "delete" }],
      ["key_event", { key: "back" }],
    ]);
  });

  it("nothing is sent before the first frame gives the canvas a size, or outside the picture", () => {
    const v = touchable();
    v.fire("pointerdown", { clientX: 10, clientY: 10 });
    v.fire("pointerup", { clientX: 10, clientY: 10 });
    v.canvas.width = 0;
    v.fire("pointerdown", { clientX: 370, clientY: 650 });
    v.fire("pointerup", { clientX: 370, clientY: 650 });
    expect(v.sent).toEqual([]);
  });

  it("draws every frame when no device is chosen yet", () => {
    const v = attach(() => null);
    v.frame("emulator-5554");
    expect(v.drawn).toHaveLength(1);
  });
});
