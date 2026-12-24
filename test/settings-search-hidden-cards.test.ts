// @vitest-environment happy-dom
//
// The "Search settings" box (public/js/settings-search.js) hides the cards that don't match and,
// when cleared, shows those again. A card some other code hid (an editor with nothing chosen, a
// desktop-only card) stays hidden through any typing and clearing.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../public/js/settings-search.js"), "utf8");

// The nesting, classes and inline hiding of public/app.html's settings pane, and the
// rules of public/css/app.css that decide which tab is on screen.
const PAGE_CSS = ".tab-pane{display:none}.tab-pane.active{display:block}.section-card{border-radius:12px;padding:20px 24px}";
const PAGE = `
  <div class="settings-content">
    <div id="stab-appearance" class="tab-pane active">
      <div class="section-card" id="theme"><div class="section-title">Theme</div></div>
      <div class="section-card" id="skin-editor" style="display:none"><div class="section-title">Skin editor</div></div>
      <div class="section-card" id="chimes" style="text-align:center"><div class="section-title">Chimes</div></div>
    </div>
    <div id="stab-sync" class="tab-pane">
      <div class="section-card" id="backup"><div class="section-title">Backup</div></div>
      <div class="section-card" id="devices"><div class="section-title">Devices</div></div>
    </div>
  </div>`;

let search: (query: string) => void;

beforeEach(() => {
  document.head.innerHTML = `<style>${PAGE_CSS}</style>`;
  document.body.innerHTML = PAGE;
  search = new Function(`${source}; return searchSettings;`)() as typeof search;
});

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

const el = (id: string) => document.getElementById(id)!;
// The page's cascade decides, so a mark with no rule behind it counts as shown.
const hidden = (id: string) => getComputedStyle(el(id)).display === "none";
const shownCards = (...ids: string[]) => ids.filter((id) => !hidden(id));
const APPEARANCE = ["theme", "skin-editor", "chimes"];
const attributes = () =>
  [...document.querySelectorAll<HTMLElement>(".tab-pane, .section-card")].map((node) => ({
    id: node.id,
    css: node.style.cssText,
    classes: [...node.classList],
    attributes: [...node.attributes].map((a) => `${a.name}=${a.value}`).sort(),
  }));

describe("searching settings", () => {
  it("shows only the matching cards, and clearing shows the ones it hid but not a card hidden by other code", () => {
    search("theme");
    expect(shownCards(...APPEARANCE)).toEqual(["theme"]);
    search("");
    expect(shownCards(...APPEARANCE)).toEqual(["theme", "chimes"]);
  });

  it("shows a card again as soon as it matches again", () => {
    search("theme");
    search("chimes");
    expect(shownCards(...APPEARANCE)).toEqual(["chimes"]);
  });

  it("does not reveal a card hidden by other code when the query matches its text", () => {
    search("skin editor");
    expect(shownCards(...APPEARANCE)).toEqual([]);
    search("   ");
    expect(shownCards(...APPEARANCE)).toEqual(["theme", "chimes"]);
  });

  it("leaves a card as other code set it while a search was active", () => {
    search("theme");
    el("theme").style.display = "none";
    el("skin-editor").style.display = "";
    el("chimes").style.display = "none";
    search("");
    expect(shownCards(...APPEARANCE)).toEqual(["skin-editor"]);
  });

  it("shows a card other code opens mid-search at once, then filters it like the rest on the next keystroke", () => {
    search("theme");
    el("skin-editor").style.display = "block";
    expect(shownCards(...APPEARANCE)).toEqual(["theme", "skin-editor"]);
    search("them");
    expect(shownCards(...APPEARANCE)).toEqual(["theme"]);
    search("");
    expect(shownCards(...APPEARANCE)).toEqual(APPEARANCE);
  });

  it("leaves nothing of its own on a card or tab after repeated searches", () => {
    const before = attributes();
    for (const query of ["theme", "", "skin", "nothing matches this", "", "backup", "c", ""]) search(query);
    expect(attributes()).toEqual(before);
  });

  // The writes public/js/settings-skins.js makes: renderEditor / renderBuiltin, and closeEditor.
  const openEditor = (name: string) => {
    el("skin-editor").style.display = "";
    el("skin-editor").innerHTML = `<div class="section-title">Edit ${name}</div><div class="skin-fields"></div>`;
  };
  const closeEditor = () => {
    el("skin-editor").style.display = "none";
    el("skin-editor").innerHTML = "";
  };
  const observersRun = () => new Promise((done) => setTimeout(done, 0));

  it("shows an open editor it had filtered out when another theme is opened in it, without a keystroke", async () => {
    openEditor("Ocean");
    search("chimes");
    expect(shownCards(...APPEARANCE)).toEqual(["chimes"]);
    openEditor("Forest");
    await observersRun();
    expect(shownCards(...APPEARANCE)).toEqual(["skin-editor", "chimes"]);
    search("chime");
    expect(shownCards(...APPEARANCE)).toEqual(["chimes"]);
  });

  it("shows a filtered-out editor that is closed and opened again mid-search", async () => {
    openEditor("Ocean");
    search("chimes");
    closeEditor();
    await observersRun();
    expect(shownCards(...APPEARANCE)).toEqual(["chimes"]);
    openEditor("Forest");
    await observersRun();
    expect(shownCards(...APPEARANCE)).toEqual(["skin-editor", "chimes"]);
  });

  it("shows a filtered-out card when only its inline display changes", async () => {
    search("theme");
    el("chimes").style.display = "block";
    await observersRun();
    expect(shownCards(...APPEARANCE)).toEqual(["theme", "chimes"]);
  });

  it("keeps an editor closed mid-search hidden once the search is cleared", async () => {
    openEditor("Ocean");
    search("chimes");
    closeEditor();
    await observersRun();
    search("");
    expect(shownCards(...APPEARANCE)).toEqual(["theme", "chimes"]);
  });

  it("keeps a card filtered out when something deeper inside it refreshes", async () => {
    search("theme");
    el("chimes").querySelector(".section-title")!.innerHTML = "<span>Chimes (3)</span>";
    await observersRun();
    expect(shownCards(...APPEARANCE)).toEqual(["theme"]);
  });

  it("watches with one observer however often it runs, and with none once cleared", () => {
    const created: { live: Set<Node> }[] = [];
    class CountingObserver {
      live = new Set<Node>();
      constructor() { created.push(this); }
      observe(target: Node) { this.live.add(target); }
      disconnect() { this.live.clear(); }
    }
    const watched = new Function("MutationObserver", `${source}; return searchSettings;`)(CountingObserver) as typeof search;
    for (const query of ["theme", "chimes", "", "backup", "c"]) watched(query);
    expect(created).toHaveLength(1);
    expect(created[0].live.size).toBe(document.querySelectorAll(".section-card").length);
    watched("");
    expect(created[0].live.size).toBe(0);
  });

  it("reacts to nothing after the search is cleared", async () => {
    search("theme");
    search("");
    const chimes = el("chimes");
    chimes.setAttribute("data-settings-search-hidden", "");
    chimes.style.display = "block";
    chimes.innerHTML = "redrawn";
    await observersRun();
    expect(chimes.hasAttribute("data-settings-search-hidden")).toBe(true);
  });

  it("filters every tab's cards but keeps only the open tab on screen", () => {
    search("backup");
    expect(hidden("stab-appearance")).toBe(false);
    expect(hidden("stab-sync")).toBe(true);
    expect(shownCards(...APPEARANCE)).toEqual([]);

    el("stab-appearance").classList.remove("active");
    el("stab-sync").classList.add("active");
    expect(hidden("stab-appearance")).toBe(true);
    expect(hidden("stab-sync")).toBe(false);
    expect(shownCards("backup", "devices")).toEqual(["backup"]);
  });
});
