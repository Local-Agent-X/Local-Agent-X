// The judge reads a native Android app's screen from uiautomator's dump. What
// is pinned: which nodes become the numbered list the planner picks from, how
// each reads, and which elements a selector names.
import { describe, expect, it } from "vitest";
import { describeElement, findElements, parseScreen, screenSnapshot, screenText } from "./android-screen.js";

const node = (attrs: string) => `<node index="0" ${attrs} />`;
const DUMP = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
${node(`text="Habits" resource-id="com.pmaj.habittracker:id/title" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[40,100][400,180]"`)}
${node(`text="" resource-id="com.pmaj.habittracker:id/habit_name" class="android.widget.EditText" content-desc="" clickable="true" enabled="true" bounds="[40,200][1040,320]"`)}
${node(`text="Save" resource-id="com.pmaj.habittracker:id/save" class="android.widget.Button" content-desc="" clickable="true" enabled="false" bounds="[40,340][540,460]"`)}
${node(`text="Saved habits &amp; streaks" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[40,480][1040,560]"`)}
${node(`text="" resource-id="" class="android.widget.ImageButton" content-desc="Add habit" clickable="true" enabled="true" bounds="[900,2200][1040,2340]"`)}
${node(`text="" resource-id="" class="android.widget.Switch" content-desc="" checkable="true" checked="true" clickable="true" enabled="true" bounds="[900,600][1040,680]"`)}
${node(`text="" resource-id="" class="android.view.View" content-desc="" clickable="false" enabled="true" bounds="[0,600][1080,700]"`)}
${node(`text="Hidden" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" bounds="[0,0][0,0]"`)}
</node></hierarchy>`;

describe("parseScreen", () => {
  const els = parseScreen(DUMP);

  it("lists what a person sees or can touch, numbered from 1, and leaves bare layout and collapsed nodes out", () => {
    expect(els.map((e) => e.n)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(els.map((e) => e.text || e.desc || e.kind)).toEqual(["Habits", "EditText", "Save", "Saved habits & streaks", "Add habit", "Switch"]);
  });

  it("taps the centre of an element, and keeps its id without the package", () => {
    const field = els[1];
    expect(field).toMatchObject({ x: 540, y: 260, id: "habit_name", editable: true });
  });

  it("reads each element as a line the planner can name by number", () => {
    expect(els.map(describeElement)).toEqual([
      `#1 text "Habits" id title`,
      `#2 field id habit_name [empty]`,
      `#3 button "Save" id save [disabled]`,
      `#4 text "Saved habits & streaks"`,
      `#5 button desc "Add habit"`,
      `#6 toggle (Switch) [on]`,
    ]);
  });

  it("gives the judge the screen's words and the planner a numbered snapshot", () => {
    expect(screenText(els)).toBe("Habits\nSave\nSaved habits & streaks\nAdd habit");
    expect(screenSnapshot(els, "com.pmaj.habittracker")).toMatch(/^app: com\.pmaj\.habittracker\nscreen elements \(6\):\n#1 /);
    expect(screenSnapshot([], "x")).toContain("(nothing on screen)");
  });
});

describe("parseScreen on a Compose screen", () => {
  // habit-tracker-android's first screen (2026-12-07): each button is a
  // clickable View with no label, and its words are child text nodes.
  const COMPOSE = `<hierarchy><node class="android.view.View" clickable="false" bounds="[0,0][1080,2400]">
<node text="Today" class="android.widget.TextView" clickable="false" bounds="[40,100][400,180]" />
<node text="" content-desc="" class="android.view.View" clickable="true" enabled="true" bounds="[40,300][1040,420]">
  <node text="" content-desc="" class="android.view.View" clickable="false" bounds="[60,320][120,400]" />
  <node text="Add habit" class="android.widget.TextView" clickable="false" bounds="[140,330][500,390]" />
</node>
<node text="" class="android.view.View" clickable="true" enabled="true" bounds="[40,500][1040,620]">
  <node text="Archived" class="android.widget.TextView" clickable="false" bounds="[60,520][300,600]" />
  <node text="habits" class="android.widget.TextView" clickable="false" bounds="[320,520][600,600]" />
</node>
<node text="" class="android.widget.EditText" clickable="true" enabled="true" bounds="[40,700][1040,820]">
  <node text="Habit name" class="android.widget.TextView" clickable="false" bounds="[60,710][300,750]" />
</node>
<node text="" content-desc="Settings" class="android.view.View" clickable="true" enabled="true" bounds="[900,40][1040,160]">
  <node text="Gear" class="android.widget.TextView" clickable="false" bounds="[920,60][1020,140]" />
</node>
</node></hierarchy>`;

  it("reads a button by the words inside it, a field by its label, and keeps a button's own label", () => {
    expect(parseScreen(COMPOSE).map(describeElement)).toEqual([
      `#1 text "Today"`,
      `#2 button "Add habit"`,
      `#3 button "Archived habits"`,
      `#4 field desc "Habit name" [empty]`,
      `#5 button desc "Settings"`,
      `#6 text "Gear"`,
    ]);
    expect(findElements(parseScreen(COMPOSE), "Habit name").map((e) => e.n)).toEqual([4]);
    expect(findElements(parseScreen(COMPOSE), "text=Add habit").map((e) => [e.x, e.y])).toEqual([[540, 360]]);
  });
});

describe("findElements", () => {
  const els = parseScreen(DUMP);
  const names = (selector: string) => findElements(els, selector).map((e) => e.n);

  it("names an element by its number, text, description or resource id", () => {
    expect(names("#3")).toEqual([3]);
    expect(names("text=Save")).toEqual([3]);
    expect(names("desc=Add habit")).toEqual([5]);
    expect(names("id=habit_name")).toEqual([2]);
    expect(names("text=\"Habits\"")).toEqual([1]);
  });

  it("prefers an exact match, so Save names the button and not the heading that contains it", () => {
    expect(names("Save")).toEqual([3]);
    expect(names("saved")).toEqual([4]);
    expect(names("habit")).toEqual([1, 2, 4, 5]);
  });

  it("names nothing for a number or id that is not on screen", () => {
    expect(names("#40")).toEqual([]);
    expect(names("id=habit")).toEqual([]);
  });
});
