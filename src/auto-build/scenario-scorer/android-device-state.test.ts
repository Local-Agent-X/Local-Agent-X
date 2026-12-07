// The emulator settings a scenario changes through the judge (clock, zone,
// screen), as the adb shell commands they become. The device is a stand-in.
import { describe, expect, it } from "vitest";
import { changeDevice, readBaseline, restoreDevice } from "./android-device-state.js";

function device(over: Record<string, string> = {}) {
  const sent: string[] = [];
  const answers: Record<string, string> = {
    "date +%s": "1796630400\n", // 2026-12-07T06:00:00Z
    "date +%z": "-0600\n",
    "wm density": "Physical density: 420\n",
    "getprop persist.sys.timezone": "America/Chicago\n",
    "wm size": "Physical size: 1080x2400\n",
    ...over,
  };
  const shell = async (args: string[]) => {
    const line = args.join(" ");
    if (line in answers) return answers[line];
    sent.push(line);
    return "";
  };
  return { shell, sent };
}

describe("changeDevice", () => {
  it("moves the clock forward from the phone's own time, with automatic time off", async () => {
    const { shell, sent } = device();
    expect(await changeDevice(shell, "advance 1 day")).toBe("moved the phone's clock forward 1 day(s)");
    expect(sent).toEqual(["cmd time_detector set_auto_detection_enabled false", `cmd alarm set-time ${(1796630400 + 86400) * 1000}`]);
  });

  it("sets a local date and time in the phone's own zone", async () => {
    const { shell, sent } = device();
    await changeDevice(shell, "date 2026-12-08 23:58");
    // 23:58 at UTC-6 is 05:58 the next day in UTC.
    expect(sent[1]).toBe(`cmd alarm set-time ${Date.UTC(2026, 11, 9, 5, 58)}`);
  });

  it("sets the time zone and the screen size in dp", async () => {
    const { shell, sent } = device();
    await changeDevice(shell, "timezone America/Los_Angeles");
    await changeDevice(shell, "screen 360x640");
    expect(sent).toEqual(["cmd alarm set-timezone America/Los_Angeles", "wm size 945x1680"]);
  });

  it("is not a device change for anything else", async () => {
    const { shell, sent } = device();
    expect(await changeDevice(shell, "scroll down")).toBeNull();
    expect(await changeDevice(shell, "advance soon")).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe("baseline", () => {
  it("puts back the real time, the starting zone and no screen override", async () => {
    const { shell, sent } = device();
    const base = await readBaseline(shell);
    expect(base).toEqual({ zone: "America/Chicago", screen: "" });
    await restoreDevice(shell, base, 1_800_000_000_000);
    expect(sent).toEqual([
      "cmd alarm set-time 1800000000000",
      "cmd time_detector set_auto_detection_enabled true",
      "cmd alarm set-timezone America/Chicago",
      "wm size reset",
    ]);
  });
});
