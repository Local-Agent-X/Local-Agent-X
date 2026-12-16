/**
 * The judge's driver for a native Android app: the counterpart of driver.ts's
 * browser. The screen is read from uiautomator (android-screen.ts), the
 * planner chooses each action from that list (step-planner.ts, platform
 * "android"), and runStep's loop is the same one the browser's steps go
 * through, so a step is taken, reported and judged the same way on both.
 *
 * Before this the judge drove only web pages, and the sealed scenarios of
 * every native Android build went unrun (label-check-sol,
 * habit-tracker-android, 2026-12-06).
 */

import { adbShell, dumpUi, keyEvent, openUrl, screenshot, swipe, tap, typeText } from "../../android/index.js";
import { findElements, parseScreen, screenSnapshot, screenText, type ScreenElement } from "./android-screen.js";
import { changeDevice } from "./android-device-state.js";
import { openFreshApp, startApp, type AppOnEmulator } from "./android-target.js";
import { pageAfterText, runContextSetup, runStep, type DriverTrace, type StepSurface } from "./driver.js";
import { chooseStepAction, type StepActionPlan } from "./step-planner.js";
import { fillText, flatText } from "./step-actions.js";
import type { ParsedScenario, ScoreStep, StepExecution } from "./types.js";

/** How long the screen is given to answer a tap before it is read again. */
const SETTLE_MS = 900;
/** The most characters deleted from a field before typing into it. */
const MAX_CLEAR = 400;
/** The most actions one scenario step may take on a phone. */
export const PHONE_ACTIONS_PER_STEP = 12;

type Device = AppOnEmulator;

export interface AndroidDriverOptions {
  scenario: ParsedScenario;
  spec: Device;
  signal?: AbortSignal;
}

const settle = () => new Promise((r) => setTimeout(r, SETTLE_MS));

export async function driveAndroidScenario(opts: AndroidDriverOptions): Promise<DriverTrace> {
  const { spec, scenario, signal } = opts;
  await openFreshApp(spec);
  await settle();
  const screen = androidSurface(spec);
  const plan: typeof chooseStepAction = (input) => chooseStepAction({ ...input, platform: "android" });
  const steps: ScoreStep[] = [];
  const stepScreenshots: string[] = [];
  const setup = await runContextSetup(screen, scenario, plan, signal);
  if (setup) {
    const after = await screen.visibleText().catch(() => "");
    stepScreenshots.push(await screenJpeg(spec.serial));
    steps.push({ ...setup, ...(after ? { pageAfter: pageAfterText(after) } : {}), consoleErrors: await crashesSince(spec.serial), networkFailures: [] });
  }
  for (let i = 0; i < scenario.steps.length && setup?.status !== "fail" && setup?.status !== "skipped"; i++) {
    signal?.throwIfAborted();
    const ran = await runStep(screen, scenario.steps[i], scenario.title, i + 1, plan, signal);
    const after = await screen.visibleText().catch(() => "");
    const away = await appInFront(spec, realIo).then((front) => (front ? "" : "(the app is no longer on screen) "), () => "");
    stepScreenshots.push(await screenJpeg(spec.serial));
    steps.push({
      index: i + 1, text: scenario.steps[i], ...ran,
      ...(after || away ? { pageAfter: pageAfterText(`${away}${after}`) } : {}),
      consoleErrors: await crashesSince(spec.serial),
      networkFailures: [],
    });
    if (ran.status === "fail") break; // halt the scenario on a hard failure, as the browser does
  }
  signal?.throwIfAborted();
  return {
    steps,
    finalUrl: `android app ${spec.package}${(await appInFront(spec, realIo).catch(() => true)) ? "" : " (no longer on screen)"}`,
    finalScreenshotBase64: await screenJpeg(spec.serial),
    stepScreenshots,
  };
}

/** The screen as runStep reads and acts on it. Actions resolve against the
 *  screen the planner last saw, so its `#N` names what it was shown. */
export function androidSurface(device: Device, io: AndroidIo = realIo): StepSurface {
  let shown: ScreenElement[] = [];
  const read = async () => parseScreen(await io.dumpUi(device.serial));
  return {
    // A phone takes more actions per thing than a web form (tap Add, type, tap
    // Save): "add Walk and Read, then check in Walk" is seven, the browser's
    // six cut it short, and the app was blamed for the check-in that was never
    // made (habit-tracker-android, 2026-12-07).
    maxActions: PHONE_ACTIONS_PER_STEP,
    snapshot: async () => {
      shown = await read();
      // Out of the app (Home, another app, the phone's Settings), the planner is told so and how to come back.
      const front = await appInFront(device, io).catch(() => true);
      const app = front ? device.package : `${device.package} is NOT on screen (another app or the home screen is); navigate "relaunch" to return to it`;
      return `${screenSnapshot(shown, app)}\n${await phoneLine(device, io)}`;
    },
    visibleText: async () => screenText(await read()),
    execute: async (plan) => executeOnScreen(device, plan, shown.length ? shown : await read(), io),
  };
}

/** What the driver does to the device: adb, swappable for tests. */
export interface AndroidIo {
  dumpUi: typeof dumpUi;
  tap: typeof tap;
  typeText: typeof typeText;
  keyEvent: typeof keyEvent;
  swipe: typeof swipe;
  openUrl: typeof openUrl;
  shell: typeof adbShell;
  settle: () => Promise<unknown>;
  /** Brings the app up from closed, its data kept (android-target.ts). */
  startApp: (device: Device) => Promise<void>;
}

const realIo: AndroidIo = { dumpUi, tap, typeText, keyEvent, swipe, openUrl, shell: adbShell, settle, startApp };

/** The one element a selector names on screen, or what the planner is told instead. */
function pickOne(elements: readonly ScreenElement[], selector: string): ScreenElement | StepExecution {
  const found = findElements(elements, selector);
  // A label and the row it sits in are one control when they share a centre.
  const distinct = found.filter((e, i) => !found.slice(0, i).some((o) => Math.abs(o.x - e.x) < 12 && Math.abs(o.y - e.y) < 12));
  if (distinct.length === 0) return { outcome: `nothing on screen matches ${selector}`, status: "fail" };
  if (distinct.length > 1) {
    const listed = distinct.slice(0, 8).map((e) => `  #${e.n} ${[e.text, e.desc, e.id].filter(Boolean).join(" / ")}`).join("\n");
    return { outcome: `${selector} matches ${distinct.length} elements, so nothing was tapped; name the one the step means by its number:\n${listed}`, status: "ok" };
  }
  return distinct[0];
}

export async function executeOnScreen(
  device: Device, plan: StepActionPlan, elements: readonly ScreenElement[], io: AndroidIo = realIo,
): Promise<StepExecution> {
  const { serial } = device;
  try {
    switch (plan.action) {
      case "click": {
        if (!plan.selector) return { outcome: "missing tap selector", status: "fail", driverError: "missing tap selector" };
        const target = pickOne(elements, plan.selector);
        if (!("n" in target)) return target;
        if (!target.enabled) return { outcome: `${plan.selector} is disabled, so it was not tapped`, status: "ok" };
        await io.tap(serial, target.x, target.y);
        await io.settle();
        return { outcome: `tapped ${plan.selector}`, status: "ok" };
      }
      case "fill": {
        if (!plan.selector) return { outcome: "missing field selector", status: "fail", driverError: "missing field selector" };
        const target = pickOne(elements, plan.selector);
        if (!("n" in target)) return target;
        const text = fillText(plan);
        await io.tap(serial, target.x, target.y);
        // What the field holds goes first: a fill replaces, as the browser's does.
        const held = Math.min(target.text.length, MAX_CLEAR);
        if (held > 0) await io.shell(serial, ["input", "keyevent", "KEYCODE_MOVE_END", ...Array<string>(held).fill("KEYCODE_DEL")]);
        // adb types printable ASCII only: "Read 📚" threw inside Android's input
        // service and left the scenario unjudged (habit-tracker-android,
        // 2026-12-07). The rest is typed, and the judge is told what was left out.
        const typeable = text.replace(/[^\x20-\x7E]/gu, "");
        const left = [...new Set(text.replace(/[\x20-\x7E]/g, ""))].join("");
        if (typeable) await io.typeText(serial, typeable);
        // The keyboard covers the lower screen, and a tap meant for what it hides would land on a key.
        if (/mInputShown=true/.test(await io.shell(serial, ["dumpsys", "input_method"]).catch(() => ""))) await io.keyEvent(serial, "back");
        await io.settle();
        if (left) {
          return {
            outcome: `typed into ${plan.selector} a value of length ${typeable.length}; the characters ${left} cannot be typed on the emulator through adb, so they were left out (the app is not at fault for their absence)`,
            status: "warn",
          };
        }
        return { outcome: `typed into ${plan.selector} a value of length ${text.length}`, status: "ok" };
      }
      case "navigate": return await navigate(device, (plan.value ?? "").trim(), io);
      case "assert-text": {
        if (!plan.value) return { outcome: "missing assertion text", status: "fail", driverError: "missing assertion text" };
        const now = screenText(parseScreen(await io.dumpUi(serial)));
        return flatText(now).includes(flatText(plan.value))
          ? { outcome: `asserted "${plan.value.slice(0, 60)}" on screen`, status: "ok" }
          : { outcome: `assertion failed: "${plan.value.slice(0, 60)}" not on screen`, status: "fail" };
      }
      // Writing an app's saved data needs a debuggable build's run-as, which a
      // judged APK need not be: the starting state is then out of reach.
      case "set-storage": return { outcome: "an Android app's saved data cannot be written by the judge", status: "skipped" };
      case "skip": return { outcome: plan.reason || "step deemed not driveable", status: "skipped" };
      default: return { outcome: `unknown action ${plan.action}`, status: "warn" };
    }
  } catch (e) {
    // adb or the device broke, not the app: no verdict was observed.
    const message = (e as Error).message.slice(0, 200);
    return { outcome: `action threw: ${message}`, status: "fail", driverError: `${plan.action} could not execute: ${message}` };
  }
}

async function navigate(device: Device, where: string, io: AndroidIo): Promise<StepExecution> {
  const { serial } = device;
  const lower = where.toLowerCase();
  if (lower === "back") {
    await io.keyEvent(serial, "back");
    await io.settle();
    return { outcome: "pressed back", status: "ok" };
  }
  // "Close the app and open it again": what survives is the app's to keep.
  if (lower === "relaunch") {
    await io.shell(serial, ["am", "force-stop", device.package]);
    await io.startApp(device);
    await io.settle();
    return { outcome: "closed the app and opened it again, its data kept", status: "ok" };
  }
  const changed = await changeDevice((args) => io.shell(serial, args), where);
  if (changed) {
    await io.settle();
    return { outcome: changed, status: "ok" };
  }
  const scroll = /^scroll\s+(up|down)$/.exec(lower);
  if (scroll) {
    const said = await io.shell(serial, ["wm", "size"]);
    const size = /Override size:\s*(\d+)x(\d+)/.exec(said) ?? /(\d+)x(\d+)/.exec(said);
    const [w, h] = size ? [Number(size[1]), Number(size[2])] : [1080, 2400];
    const [from, to] = scroll[1] === "down" ? [0.7, 0.3] : [0.3, 0.7];
    await io.swipe(serial, w / 2, h * from, w / 2, h * to, 400);
    await io.settle();
    return { outcome: `scrolled ${scroll[1]}`, status: "ok" };
  }
  if (where.includes("://")) {
    await io.openUrl(serial, where);
    await io.settle();
    return { outcome: `opened ${where}`, status: "ok" };
  }
  return {
    outcome: `cannot navigate to "${where}" on a phone`, status: "fail",
    driverError: `navigate needs back, relaunch, scroll up or down, advance N days, date, timezone, screen, or a deep link; got "${where}"`,
  };
}

/**
 * The phone's clock and zone, and the zone the scenario began in. Asked to
 * "return to the original time zone", the planner skipped the step: nothing it
 * was shown said which zone that was (habit-tracker-android, 2026-12-07).
 */
async function phoneLine(device: Device, io: AndroidIo): Promise<string> {
  const now = (await io.shell(device.serial, ["date", "+%Y-%m-%d %H:%M"]).catch(() => "")).trim();
  const zone = (await io.shell(device.serial, ["getprop", "persist.sys.timezone"]).catch(() => "")).trim();
  if (!now && !zone) return "";
  return `phone: ${now || "clock unknown"} local time, time zone ${zone || "unknown"} (the scenario started in ${device.baseline.zone || "unknown"})`;
}

/** Whether the app is the one on screen (a crash or a stray Back leaves it). */
async function appInFront(device: Device, io: AndroidIo): Promise<boolean> {
  const said = await io.shell(device.serial, ["dumpsys", "activity", "activities", "|", "grep", "ResumedActivity"]);
  return said.includes(`${device.package}/`);
}

/** The app's crashes since the last read, then cleared: the step's "console errors". */
async function crashesSince(serial: string): Promise<string[]> {
  const log = await adbShell(serial, ["logcat", "-d", "-b", "crash"]).catch(() => "");
  await adbShell(serial, ["logcat", "-b", "crash", "-c"]).catch(() => ""); // nothing to clear
  return log.split("\n").filter((l) => /FATAL EXCEPTION|Exception|Error:/.test(l)).slice(0, 3).map((l) => l.trim().slice(0, 200));
}

/** The screen as a small JPEG for the judge's eyes; "" when none could be taken. */
async function screenJpeg(serial: string): Promise<string> {
  try {
    const sharp = (await import("sharp")).default;
    return (await sharp(await screenshot(serial)).resize({ width: 540 }).jpeg({ quality: 60 }).toBuffer()).toString("base64");
  } catch {
    return ""; // the judge then scores from the screen's text
  }
}
