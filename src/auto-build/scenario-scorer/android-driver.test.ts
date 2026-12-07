// The judge's Android driver: each planned action carried out on the device
// through adb, and a scenario step taken through the same loop as the
// browser's. The device is a stand-in recording what was sent to it.
import { describe, expect, it, vi } from "vitest";
import { androidSurface, executeOnScreen, type AndroidIo } from "./android-driver.js";
import { parseScreen } from "./android-screen.js";
import { runStep } from "./driver.js";
import type { StepActionPlan } from "./step-planner.js";

const device = { apk: "app.apk", package: "com.pmaj.habittracker", serial: "emulator-5554" };

const node = (attrs: string) => `<node ${attrs} enabled="true" />`;
function dump(nameText = "") {
  return `<hierarchy>
${node(`text="${nameText}" resource-id="com.pmaj.habittracker:id/habit_name" class="android.widget.EditText" clickable="true" bounds="[0,200][1000,300]"`)}
${node(`text="Save" class="android.widget.Button" clickable="true" bounds="[0,400][500,500]"`)}
${node(`text="Delete" class="android.widget.Button" clickable="true" bounds="[0,600][500,700]"`)}
${node(`text="Delete" class="android.widget.Button" clickable="true" bounds="[0,800][500,900]"`)}
</hierarchy>`;
}

function fakeIo(screens: string[] = [dump()], keyboardShown = false) {
  const sent: string[] = [];
  let shown = 0;
  const io: AndroidIo = {
    dumpUi: async () => screens[Math.min(shown++, screens.length - 1)],
    tap: async (_s, x, y) => { sent.push(`tap ${x},${y}`); },
    typeText: async (_s, text) => { sent.push(`type ${text}`); },
    keyEvent: async (_s, key) => { sent.push(`key ${key}`); },
    swipe: async (_s, x1, y1, x2, y2) => { sent.push(`swipe ${x1},${y1}->${x2},${y2}`); },
    openUrl: async (_s, url) => { sent.push(`open ${url}`); },
    shell: async (_s, args) => {
      if (args[0] === "wm") return "Physical size: 1080x2400";
      if (args[0] === "dumpsys") return keyboardShown ? "mInputShown=true" : "mInputShown=false";
      sent.push(`shell ${args.join(" ")}`);
      return "";
    },
    settle: async () => {},
  };
  return { io, sent };
}

const els = parseScreen(dump("old"));
const act = (plan: StepActionPlan, io: AndroidIo) => executeOnScreen(device, plan, els, io);

describe("executeOnScreen", () => {
  it("taps the centre of the one element a selector names", async () => {
    const { io, sent } = fakeIo();
    expect(await act({ action: "click", selector: "text=Save" }, io)).toMatchObject({ status: "ok", outcome: "tapped text=Save" });
    expect(sent).toEqual(["tap 250,450"]);
  });

  it("taps nothing when a selector matches several, and lists them by number for the planner", async () => {
    const { io, sent } = fakeIo();
    const r = await act({ action: "click", selector: "Delete" }, io);
    expect(r.status).toBe("ok");
    expect(r.outcome).toMatch(/matches 2 elements, so nothing was tapped[\s\S]*#3 Delete[\s\S]*#4 Delete/);
    expect(sent).toEqual([]);
  });

  it("fails the step, as the app's answer, when nothing on screen matches", async () => {
    const { io } = fakeIo();
    const r = await act({ action: "click", selector: "text=Archive" }, io);
    expect(r).toEqual({ outcome: "nothing on screen matches text=Archive", status: "fail" });
  });

  it("replaces what a field holds, then closes the keyboard so the next tap reaches the app", async () => {
    const { io, sent } = fakeIo([dump()], true);
    const r = await act({ action: "fill", selector: "id=habit_name", value: "Read 10 pages" }, io);
    expect(r.status).toBe("ok");
    expect(sent).toEqual([
      "tap 500,250",
      "shell input keyevent KEYCODE_MOVE_END KEYCODE_DEL KEYCODE_DEL KEYCODE_DEL",
      "type Read 10 pages",
      "key back",
    ]);
  });

  it("types a length of text without the planner writing it out", async () => {
    const { io, sent } = fakeIo();
    await executeOnScreen(device, { action: "fill", selector: "#1", value: "a", valueLength: 5 }, parseScreen(dump()), io);
    expect(sent).toEqual(["tap 500,250", "type aaaaa"]);
  });

  it("goes back, scrolls and opens a deep link; anything else is no phone navigation", async () => {
    const { io, sent } = fakeIo();
    await act({ action: "navigate", value: "back" }, io);
    await act({ action: "navigate", value: "scroll down" }, io);
    await act({ action: "navigate", value: "habits://today" }, io);
    expect(sent).toEqual(["key back", "swipe 540,1680->540,720", "open habits://today"]);
    const r = await act({ action: "navigate", value: "/settings" }, io);
    expect(r.status).toBe("fail");
    expect(r.driverError).toMatch(/back, home, scroll/);
  });

  it("checks text against the screen as it is now", async () => {
    const { io } = fakeIo([dump("Read 10 pages")]);
    expect((await act({ action: "assert-text", value: "read 10  PAGES" }, io)).status).toBe("ok");
    expect((await act({ action: "assert-text", value: "Streak: 3" }, io)).status).toBe("fail");
  });

  it("calls a broken device the harness's failure, not the app's", async () => {
    const { io } = fakeIo();
    io.tap = async () => { throw new Error("device 'emulator-5554' not found"); };
    const r = await act({ action: "click", selector: "text=Save" }, io);
    expect(r.status).toBe("fail");
    expect(r.driverError).toMatch(/not found/);
  });
});

describe("runStep on an Android screen", () => {
  it("takes every action a step names through the browser's loop, and reports what each made appear", async () => {
    const { io, sent } = fakeIo([dump(), dump(), dump(), dump("Read"), dump("Read")]);
    const plans: StepActionPlan[] = [
      { action: "fill", selector: "#1", value: "Read" },
      { action: "click", selector: "text=Save" },
      { action: "done" },
    ];
    const seen: string[] = [];
    const plan = vi.fn(async (input: { snapshot: string }) => { seen.push(input.snapshot); return plans.shift()!; });
    const step = await runStep(androidSurface(device, io), "Type Read and save it", "Add a habit", 1, plan);
    expect(step.status).toBe("ok");
    expect(step.action).toBe("fill → #1; click → text=Save");
    expect(sent).toEqual(["tap 500,250", "type Read", "tap 250,450"]);
    expect(seen[0]).toMatch(/^app: com\.pmaj\.habittracker\n/);
  });
});
