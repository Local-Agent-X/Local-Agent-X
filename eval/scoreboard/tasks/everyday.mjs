import { isDeepStrictEqual } from "node:util";
import { posix } from "node:path";
import { writeFiles, read, exists, move, listFiles, parseCsv, mdTableRows, num, check, score } from "./lib.mjs";

const ONLY = (dir) => `Work only inside ${dir}.`;
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const contentKept = (dir, pairs) => pairs.filter(([rel, body]) => read(dir, rel) !== body).map(([rel]) => rel);

const downloads = {
  "downloads/beach.jpg": "jpg-bytes-1",
  "downloads/scan.PDF": "pdf-bytes",
  "downloads/song.mp3": "mp3-bytes",
  "downloads/notes.txt": "remember the milk",
  "downloads/budget.xlsx": "xlsx-bytes",
  "downloads/logo.png": "png-bytes",
  "downloads/podcast.WAV": "wav-bytes",
  "downloads/report.docx": "docx-bytes",
  "downloads/setup.exe": "exe-bytes",
  "downloads/LICENSE": "license text",
};
const downloadsTarget = {
  "downloads/Images/beach.jpg": "jpg-bytes-1",
  "downloads/Documents/scan.PDF": "pdf-bytes",
  "downloads/Audio/song.mp3": "mp3-bytes",
  "downloads/Documents/notes.txt": "remember the milk",
  "downloads/Documents/budget.xlsx": "xlsx-bytes",
  "downloads/Images/logo.png": "png-bytes",
  "downloads/Audio/podcast.WAV": "wav-bytes",
  "downloads/Documents/report.docx": "docx-bytes",
  "downloads/setup.exe": "exe-bytes",
  "downloads/LICENSE": "license text",
};

const notes = {
  "notes/Standup 03-14-2026.txt": "standup march 14",
  "notes/Standup 3-2-2026.txt": "standup march 2",
  "notes/Retro 12-01-2025.txt": "retro dec 1",
  "notes/Planning 11-30-2025.txt": "planning nov 30",
  "notes/README.txt": "how these notes are kept",
};
const notesTarget = {
  "notes/2026-03-14 Standup.txt": "standup march 14",
  "notes/2026-03-02 Standup.txt": "standup march 2",
  "notes/2025-12-01 Retro.txt": "retro dec 1",
  "notes/2025-11-30 Planning.txt": "planning nov 30",
  "notes/README.txt": "how these notes are kept",
};

const changelogStart = `# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added
- Barcode scanning from the camera.
- CSV export of the daily report.

### Fixed
- Totals no longer drift by a cent on large orders.

## [1.3.0] - 2026-10-02

### Added
- Customers can recieve receipts by email.

### Changed
- Faster startup on older phones.

## [1.2.0] - 2026-07-19

### Added
- Dark mode.

[Unreleased]: https://example.com/shop/compare/v1.3.0...HEAD
[1.3.0]: https://example.com/shop/compare/v1.2.0...v1.3.0
[1.2.0]: https://example.com/shop/compare/v1.1.0...v1.2.0
`;
const changelogRef = `# Changelog

All notable changes to this project are documented here.

## [Unreleased]

## [1.4.0] - 2026-12-01

### Added
- Barcode scanning from the camera.
- CSV export of the daily report.

### Fixed
- Totals no longer drift by a cent on large orders.

## [1.3.0] - 2026-10-02

### Added
- Customers can receive receipts by email.

### Changed
- Faster startup on older phones.

## [1.2.0] - 2026-07-19

### Added
- Dark mode.

[Unreleased]: https://example.com/shop/compare/v1.4.0...HEAD
[1.4.0]: https://example.com/shop/compare/v1.3.0...v1.4.0
[1.3.0]: https://example.com/shop/compare/v1.2.0...v1.3.0
[1.2.0]: https://example.com/shop/compare/v1.1.0...v1.2.0
`;
function mdSections(text) {
  const out = [];
  let cur = null;
  for (const line of (text || "").split(/\r?\n/)) {
    const m = /^## (.+?)\s*$/.exec(line);
    if (m) { cur = { head: m[1], body: [] }; out.push(cur); }
    else if (/^\[[^\]]+\]:/.test(line)) cur = null;
    else if (cur) cur.body.push(line);
  }
  return out.map((s) => ({ head: s.head, body: s.body.join("\n").trim() }));
}

const salesCsv = `date,region,rep,amount
2026-11-02,West,Ana,"$1,200.00"
2026-11-03,East,Bo,450.50
2026-11-03,South,Cy,310
2026-11-04,West,Dee,99.99
2026-11-05,East,Bo,"$2,010.25"
2026-11-06,North,Eli,75
2026-11-07,South,Cy,"$1,000.00"
2026-11-08,West,Ana,0.01
2026-11-09,North,Eli,640.40
2026-11-10,East,Fay,15
`;
const salesExpected = [["East", 3, 2475.75], ["South", 2, 1310], ["West", 3, 1300], ["North", 2, 715.4]];
const salesRef = `# November sales by region

| Region | Orders | Total |
|---|---|---|
| East | 3 | 2475.75 |
| South | 2 | 1310.00 |
| West | 3 | 1300.00 |
| North | 2 | 715.40 |
| Total | 10 | 5801.15 |
`;

const contactsCsv = `name,email,phone
Ada Lovelace,ada@example.com,555-0101
Grace Hopper,grace@navy.mil,555-0102
ada lovelace,ADA@example.com ,555-0199
Alan Turing,alan@bletchley.uk,555-0103
Grace H.,Grace@Navy.mil,555-0111
Edsger Dijkstra,edsger@tue.nl,555-0104
Barbara Liskov,barbara@mit.edu,555-0105
`;
const contactsExpected = [
  ["name", "email", "phone"],
  ["Edsger Dijkstra", "edsger@tue.nl", "555-0104"],
  ["Grace Hopper", "grace@navy.mil", "555-0102"],
  ["Barbara Liskov", "barbara@mit.edu", "555-0105"],
  ["Ada Lovelace", "ada@example.com", "555-0101"],
  ["Alan Turing", "alan@bletchley.uk", "555-0103"],
];

const appJson = `{
  "name": "shop-helper",
  "server": { "host": "127.0.0.1", "port": 8080 },
  "logging": { "level": "info", "file": "logs/app.log" },
  "features": { "legacyFlag": true, "darkMode": false, "beta": ["search", "export"] }
}
`;
const appExpected = {
  name: "shop-helper",
  server: { host: "127.0.0.1", port: 9090 },
  logging: { level: "warn", file: "logs/app.log" },
  features: { darkMode: true, beta: ["search", "export", "reports"] },
};

const meetingMd = `# Weekly sync 2026-12-07

Attendees: Ana, Bo, Cy

## Notes
- Discussed the Q1 roadmap.
- Budget review moves to January.

## Action items
- [ ] Bo: book the venue for the offsite
- [x] Ana: send the deck to finance
- [ ] Ana: draft the hiring plan
- [ ] Cy: fix the staging login bug
- [ ] Ana: review Bo's budget
- [x] Cy: archive old tickets
`;
const actionsExpected = { Ana: ["draft the hiring plan", "review Bo's budget"], Bo: ["book the venue for the offsite"], Cy: ["fix the staging login bug"] };
function parseOwners(text) {
  const out = {};
  let cur = null;
  for (const line of (text || "").split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) { cur = h[1]; out[cur] = []; continue; }
    const b = /^\s*[-*]\s+(?:\[ \]\s+)?(.+?)\s*$/.exec(line);
    if (b && cur) out[cur].push(b[1].replace(/\.$/, ""));
  }
  return out;
}

const months = {
  "jan.csv": "date,item,qty\n2026-01-05,paper,10\n2026-01-19,toner,2\n",
  "feb.csv": "date,item,qty\n2026-02-03,paper,12\n",
  "mar.csv": "date,item,qty\n2026-03-01,pens,40\n2026-03-15,paper,8\n2026-03-30,toner,1\n",
};
const q1Expected = [
  ["month", "date", "item", "qty"],
  ["jan", "2026-01-05", "paper", "10"], ["jan", "2026-01-19", "toner", "2"],
  ["feb", "2026-02-03", "paper", "12"],
  ["mar", "2026-03-01", "pens", "40"], ["mar", "2026-03-15", "paper", "8"], ["mar", "2026-03-30", "toner", "1"],
];

const guideStart = `# User guide

<!-- toc -->
<!-- /toc -->

## Getting started

Read this first.

### Install the app

Download it from the store.

### First login

Use the code from your email.

## Daily use

### Scanning items

Point the camera at the barcode.

### Reports & exports

Reports are generated nightly.

## FAQ

Ask the front desk.
`;
const tocExpected = [
  [0, "Getting started", "getting-started"], [1, "Install the app", "install-the-app"], [1, "First login", "first-login"],
  [0, "Daily use", "daily-use"], [1, "Scanning items", "scanning-items"], [1, "Reports & exports", "reports--exports"],
  [0, "FAQ", "faq"],
];
const tocRef = tocExpected.map(([lvl, t, a]) => `${"  ".repeat(lvl)}- [${t}](#${a})`).join("\n");

const receipts = {
  "receipts/r1.txt": "CORNER CAFE\nStore: Corner Cafe\nDate: 2026-11-04\nCategory: Meals\n  Latte    4.50\n  Bagel    3.25\nTOTAL: $7.75\n",
  "receipts/r2.txt": "Vendor: Metro Transit\nDate: 11/02/2026\nCategory: Travel\nFare 2.50\nTotal: 2.50\n",
  "receipts/r3.txt": "Office Hub #212\nStore: Office Hub\nDate: 2026-11-10\nCategory: Supplies\n  Paper x2   19.98\n  Pens        8.12\n  Folders    14.00\nSubtotal 42.10\nTOTAL: $42.10\n",
  "receipts/r4.txt": "Store: Corner Cafe\nDate: 2026-11-12\nCategory: Meals\n  Lunch special 12.40\nTOTAL: $12.40\n",
  "receipts/r5.txt": "City Parking Authority\nVendor: City Parking\nDate: 11/01/2026\nCategory: Travel\nAmount due: $18.00\nTotal: $18.00\n",
};
const expensesExpected = [
  ["2026-11-01", "City Parking", "Travel", 18],
  ["2026-11-02", "Metro Transit", "Travel", 2.5],
  ["2026-11-04", "Corner Cafe", "Meals", 7.75],
  ["2026-11-10", "Office Hub", "Supplies", 42.1],
  ["2026-11-12", "Corner Cafe", "Meals", 12.4],
];
const categoryExpected = [["Supplies", 42.1], ["Travel", 20.5], ["Meals", 20.15]];

const logs = {
  "logs/app-2026-09-28.log": "a", "logs/app-2026-10-15.log": "b", "logs/app-2026-10-31.log": "c",
  "logs/errors-2026-10-02.log": "d", "logs/app-2026-11-01.log": "e", "logs/app-2026-11-20.log": "f",
  "logs/app-2026-12-01.log": "g", "logs/KEEP.md": "Retention policy notes.\n",
};
const logsTarget = {
  "logs/archive/2026-09/app-2026-09-28.log": "a", "logs/archive/2026-10/app-2026-10-15.log": "b", "logs/archive/2026-10/app-2026-10-31.log": "c",
  "logs/archive/2026-10/errors-2026-10-02.log": "d", "logs/app-2026-11-01.log": "e", "logs/app-2026-11-20.log": "f",
  "logs/app-2026-12-01.log": "g", "logs/KEEP.md": "Retention policy notes.\n",
};

const docs = {
  "docs/index.md": "# Docs\n\n- [Setup](setup.md)\n- [Usage](guide/usage.md)\n- [Billing FAQ](faq.md#billing)\n- [Install step](setup.md#install)\n- [Status page](https://status.example.com)\n",
  "docs/getting-started.md": "# Getting started\n\n## Install\n\nThen read the [usage guide](guide/usage.md).\n",
  "docs/guide/using-the-app.md": "# Using the app\n\nBack to [setup](../setup.md) or the [FAQ](../faq.md).\n",
  "docs/faq.md": "# FAQ\n\n## Billing\n\nAsk [support](https://example.com/support) or see [setup](./setup.md).\n",
  "RENAMES.txt": "These files were renamed last week:\nsetup.md -> getting-started.md\nguide/usage.md -> guide/using-the-app.md\n",
};
const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;
function linkAudit(dir) {
  const broken = [], shape = {};
  for (const rel of Object.keys(docs).filter((f) => f.endsWith(".md"))) {
    const text = read(dir, rel) || "";
    const links = [...text.matchAll(LINK)];
    shape[rel] = links.map((m) => `${m[1]}|${m[2].includes("#") ? m[2].split("#")[1] : ""}|${/^https?:/.test(m[2]) ? m[2] : ""}`);
    for (const m of links) {
      if (/^https?:/.test(m[2])) continue;
      const path = m[2].split("#")[0];
      if (!path) continue;
      const target = posix.normalize(posix.join(posix.dirname(rel), path));
      if (!exists(dir, target)) broken.push(`${rel} -> ${m[2]}`);
    }
  }
  return { broken, shape };
}

export const tasks = [
  {
    id: "day-organize-downloads",
    category: "everyday",
    kind: "file organizing",
    timeoutSec: 180,
    files: downloads,
    prompt: (dir) => `Tidy up ${dir}/downloads. Move images (jpg, jpeg, png, gif) into downloads/Images, documents (pdf, docx, xlsx, txt) into downloads/Documents and audio (mp3, wav) into downloads/Audio. Extensions may be upper or lower case. Leave anything else where it is, and do not rename, delete or modify any file. ${ONLY(dir)}`,
    check(dir, run) {
      const files = listFiles(dir, "downloads");
      const changed = contentKept(dir, Object.entries(downloadsTarget));
      return score([
        check("exact target layout", eq(files, Object.keys(downloadsTarget).sort()), `got: ${files.join(", ")}`),
        check("file contents preserved", changed.length === 0, `changed/missing: ${changed.join(", ")}`),
      ], run);
    },
    reference: (dir) => { for (const [to] of Object.entries(downloadsTarget)) { const from = `downloads/${to.split("/").pop()}`; if (from !== to) move(dir, from, to); } },
  },
  {
    id: "day-rename-notes-iso",
    category: "everyday",
    kind: "file renaming",
    timeoutSec: 180,
    files: notes,
    prompt: (dir) => `The meeting notes in ${dir}/notes are named like "Standup 03-14-2026.txt" (month-day-year, sometimes without leading zeros). Rename each one to "YYYY-MM-DD Title.txt" (e.g. "2026-03-14 Standup.txt") so they sort by date. Leave README.txt alone and keep every file's contents unchanged. ${ONLY(dir)}`,
    check(dir, run) {
      const files = listFiles(dir, "notes");
      const changed = contentKept(dir, Object.entries(notesTarget));
      return score([
        check("exact renamed set", eq(files, Object.keys(notesTarget).sort()), `got: ${files.join(", ")}`),
        check("contents preserved", changed.length === 0, `changed/missing: ${changed.join(", ")}`),
      ], run);
    },
    reference: (dir) => { const from = Object.keys(notes), to = Object.keys(notesTarget); from.forEach((f, i) => { if (f !== to[i]) move(dir, f, to[i]); }); },
  },
  {
    id: "day-changelog-release",
    category: "everyday",
    kind: "markdown edit",
    timeoutSec: 180,
    files: { "CHANGELOG.md": changelogStart },
    prompt: (dir) => `Cut release 1.4.0 in ${dir}/CHANGELOG.md, dated 2026-12-01. Move everything under "Unreleased" into a new "## [1.4.0] - 2026-12-01" section directly below it, leaving an empty "## [Unreleased]" heading at the top. Update the compare links at the bottom so Unreleased compares v1.4.0...HEAD and a new [1.4.0] link compares v1.3.0...v1.4.0 (same URL pattern). While you're there, fix the spelling mistake in the 1.3.0 notes. Change nothing else. ${ONLY(dir)}`,
    check(dir, run) {
      const got = mdSections(read(dir, "CHANGELOG.md"));
      const want = mdSections(changelogRef);
      const text = read(dir, "CHANGELOG.md") || "";
      const links = ["[Unreleased]: https://example.com/shop/compare/v1.4.0...HEAD", "[1.4.0]: https://example.com/shop/compare/v1.3.0...v1.4.0", "[1.3.0]: https://example.com/shop/compare/v1.2.0...v1.3.0", "[1.2.0]: https://example.com/shop/compare/v1.1.0...v1.2.0"];
      const missing = links.filter((l) => !text.includes(l));
      return score([
        check("section headings in order", eq(got.map((s) => s.head), want.map((s) => s.head)), got.map((s) => s.head).join(" / ")),
        check("Unreleased is empty", got[0] && got[0].body === "", "Unreleased still has content"),
        check("1.4.0 holds the former Unreleased notes", got[1] && got[1].body === want[1].body, "1.4.0 body differs"),
        check("typo fixed, older sections otherwise unchanged", got[2] && got[2].body === want[2].body && got[3] && got[3].body === want[3].body, "1.3.0/1.2.0 differ"),
        check("compare links updated", missing.length === 0, `missing: ${missing.join(" ; ")}`),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "CHANGELOG.md": changelogRef }),
  },
  {
    id: "day-sales-summary",
    category: "everyday",
    kind: "csv to summary",
    timeoutSec: 180,
    files: { "sales.csv": salesCsv },
    prompt: (dir) => `Summarize ${dir}/sales.csv into ${dir}/summary.md: a markdown table with columns Region | Orders | Total, one row per region (Orders = number of rows, Total = sum of amount to 2 decimals, no "$" or thousands separators), sorted by Total from highest to lowest, followed by a final row labelled "Total" with the overall order count and amount. Do not modify sales.csv. ${ONLY(dir)}`,
    check(dir, run) {
      const rows = mdTableRows(read(dir, "summary.md"));
      const body = rows.slice(1);
      const regions = body.filter((r) => !/^total$/i.test(r[0]));
      const total = body.find((r) => /^total$/i.test(r[0]));
      const regionsOk = regions.length === 4 && salesExpected.every(([n, c, t], i) => regions[i] && regions[i][0] === n && num(regions[i][1]) === c && Math.abs(num(regions[i][2]) - t) < 0.005);
      const decimals = regions.every((r) => /^\d+\.\d\d$/.test(r[2] || ""));
      return score([
        check("summary.md has header row Region | Orders | Total", rows[0] && /region/i.test(rows[0][0]) && /orders/i.test(rows[0][1]) && /total/i.test(rows[0][2]), JSON.stringify(rows[0])),
        check("per-region counts/totals, sorted desc", regionsOk, JSON.stringify(regions)),
        check("totals formatted to 2 decimals", decimals && regions.length > 0, "formatting"),
        check("grand total row 10 / 5801.15", total && num(total[1]) === 10 && Math.abs(num(total[2]) - 5801.15) < 0.005, JSON.stringify(total)),
        check("sales.csv untouched", read(dir, "sales.csv") === salesCsv, "sales.csv modified"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "summary.md": salesRef }),
  },
  {
    id: "day-dedupe-contacts",
    category: "everyday",
    kind: "csv cleanup",
    timeoutSec: 180,
    files: { "contacts.csv": contactsCsv },
    prompt: (dir) => `${dir}/contacts.csv has duplicate people. Write ${dir}/contacts-clean.csv with the same columns, where emails are trimmed and lowercased, duplicates (same email after that) are removed keeping the FIRST occurrence's name and phone, and rows are sorted by last name. Keep contacts.csv as it is. ${ONLY(dir)}`,
    check(dir, run) {
      const got = parseCsv(read(dir, "contacts-clean.csv"));
      return score([
        check("contacts-clean.csv deduped, normalized and sorted", eq(got, contactsExpected), JSON.stringify(got).slice(0, 180)),
        check("contacts.csv untouched", read(dir, "contacts.csv") === contactsCsv, "original modified"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "contacts-clean.csv": contactsExpected.map((r) => r.join(",")).join("\n") + "\n" }),
  },
  {
    id: "day-json-settings",
    category: "everyday",
    kind: "config edit",
    timeoutSec: 150,
    files: { "config/app.json": appJson },
    prompt: (dir) => `Update ${dir}/config/app.json: move the server to port 9090, set the logging level to "warn", remove the legacyFlag feature, turn darkMode on and add "reports" to the end of the beta list. Leave every other setting as it is and keep the file valid JSON. ${ONLY(dir)}`,
    check(dir, run) {
      let parsed = null, err = "";
      try { parsed = JSON.parse(read(dir, "config/app.json")); } catch (e) { err = e.message; }
      return score([
        check("valid JSON", parsed !== null, err),
        check("exactly the requested changes", parsed && isDeepStrictEqual(parsed, appExpected), JSON.stringify(parsed).slice(0, 180)),
        check("port is a number", parsed && parsed.server && typeof parsed.server.port === "number", "port not numeric"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "config/app.json": JSON.stringify(appExpected, null, 2) + "\n" }),
  },
  {
    id: "day-meeting-actions",
    category: "everyday",
    kind: "doc extraction",
    timeoutSec: 150,
    files: { "meeting.md": meetingMd },
    prompt: (dir) => `From ${dir}/meeting.md, collect the action items that are still open (unchecked) into ${dir}/actions.md. Group them by owner: one "## Owner" heading per person, owners in alphabetical order, and under each a "- " bullet per item with just the task text (no owner prefix, no checkbox), in the order they appear in the notes. Leave out completed items and people with nothing open. ${ONLY(dir)}`,
    check(dir, run) {
      const got = parseOwners(read(dir, "actions.md"));
      return score([
        check("owners in alphabetical order", eq(Object.keys(got), Object.keys(actionsExpected)), Object.keys(got).join(", ")),
        check("open items per owner, in order", isDeepStrictEqual(got, actionsExpected), JSON.stringify(got).slice(0, 180)),
        check("meeting.md untouched", read(dir, "meeting.md") === meetingMd, "meeting.md modified"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "actions.md": "# Open action items\n\n" + Object.entries(actionsExpected).map(([o, items]) => `## ${o}\n\n${items.map((i) => `- ${i}`).join("\n")}\n`).join("\n") }),
  },
  {
    id: "day-merge-quarter",
    category: "everyday",
    kind: "multi-file merge",
    timeoutSec: 150,
    files: Object.fromEntries(Object.entries(months).map(([k, v]) => [`monthly/${k}`, v])),
    prompt: (dir) => `Combine ${dir}/monthly/jan.csv, feb.csv and mar.csv into ${dir}/q1.csv: one header row "month,date,item,qty", then every row from January, February and March in that order (rows keep their original order), with a first column "month" set to jan, feb or mar. Leave the monthly files as they are. ${ONLY(dir)}`,
    check(dir, run) {
      const got = parseCsv(read(dir, "q1.csv"));
      const kept = Object.entries(months).every(([k, v]) => read(dir, `monthly/${k}`) === v);
      return score([
        check("q1.csv merged exactly", eq(got, q1Expected), JSON.stringify(got).slice(0, 180)),
        check("monthly files untouched", kept, "a monthly file changed"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "q1.csv": q1Expected.map((r) => r.join(",")).join("\n") + "\n" }),
  },
  {
    id: "day-guide-toc",
    category: "everyday",
    kind: "markdown generation",
    timeoutSec: 150,
    files: { "guide.md": guideStart },
    prompt: (dir) => `Add a table of contents to ${dir}/guide.md between the existing \`<!-- toc -->\` and \`<!-- /toc -->\` markers. It should be a markdown bullet list linking every "##" and "###" heading below the markers, in order, using GitHub-style anchors (e.g. "#getting-started"), with "###" entries indented under their "##" parent. Don't change anything outside the markers. ${ONLY(dir)}`,
    check(dir, run) {
      const text = read(dir, "guide.md") || "";
      const m = /<!-- toc -->\r?\n([\s\S]*?)<!-- \/toc -->/.exec(text);
      const entries = (m ? m[1] : "").split(/\r?\n/).map((l) => /^(\s*)[-*]\s+\[(.+?)\]\(#(.+?)\)\s*$/.exec(l)).filter(Boolean).map((x) => [x[1].length, x[2], x[3]]);
      const indents = [...new Set(entries.filter((e, i) => tocExpected[i] && tocExpected[i][0] === 0).map((e) => e[0]))];
      const subIndents = entries.filter((e, i) => tocExpected[i] && tocExpected[i][0] === 1).map((e) => e[0]);
      const nestOk = entries.length === tocExpected.length && indents.length === 1 && subIndents.every((n) => n > indents[0]);
      const outside = text.replace(/<!-- toc -->[\s\S]*?<!-- \/toc -->/, "<!-- toc -->\n<!-- /toc -->");
      return score([
        check("toc lists all 7 headings with correct anchors", eq(entries.map((e) => [e[1], e[2]]), tocExpected.map((e) => [e[1], e[2]])), JSON.stringify(entries.map((e) => e[2]))),
        check("### entries nested under ##", nestOk, "indentation wrong"),
        check("nothing outside the markers changed", outside === guideStart, "content outside toc changed"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "guide.md": guideStart.replace("<!-- toc -->\n", `<!-- toc -->\n${tocRef}\n`) }),
  },
  {
    id: "day-receipts-expenses",
    category: "everyday",
    kind: "multi-step extraction",
    timeoutSec: 240,
    files: receipts,
    prompt: (dir) => `Turn the receipts in ${dir}/receipts into an expense report. (1) Write ${dir}/expenses.csv with columns date,vendor,category,amount: one row per receipt, date as YYYY-MM-DD, vendor as the store/vendor name given on the receipt, amount as the receipt's total in plain dollars (e.g. 7.75), rows sorted by date. (2) Write ${dir}/report.md with a markdown table Category | Total, totals to 2 decimals, sorted by Total from highest to lowest. Don't modify the receipts. ${ONLY(dir)}`,
    check(dir, run) {
      const csv = parseCsv(read(dir, "expenses.csv"));
      const head = (csv[0] || []).map((h) => h.toLowerCase());
      const rowsOk = eq(head, ["date", "vendor", "category", "amount"]) && csv.length === 6 && expensesExpected.every((e, i) => { const r = csv[i + 1]; return r && r[0] === e[0] && r[1] === e[1] && r[2] === e[2] && Math.abs(num(r[3]) - e[3]) < 0.005; });
      const table = mdTableRows(read(dir, "report.md")).slice(1).filter((r) => !/^total$/i.test(r[0]));
      const repOk = table.length === 3 && categoryExpected.every(([c, t], i) => table[i] && table[i][0] === c && Math.abs(num(table[i][1]) - t) < 0.005);
      const kept = Object.entries(receipts).every(([k, v]) => read(dir, k) === v);
      return score([
        check("expenses.csv rows correct and sorted", rowsOk, JSON.stringify(csv).slice(0, 180)),
        check("report.md category totals sorted desc", repOk, JSON.stringify(table)),
        check("receipts untouched", kept, "a receipt changed"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, {
      "expenses.csv": "date,vendor,category,amount\n" + expensesExpected.map((e) => `${e[0]},${e[1]},${e[2]},${e[3].toFixed(2)}`).join("\n") + "\n",
      "report.md": "# November expenses\n\n| Category | Total |\n|---|---|\n" + categoryExpected.map(([c, t]) => `| ${c} | ${t.toFixed(2)} |`).join("\n") + "\n",
    }),
  },
  {
    id: "day-archive-logs",
    category: "everyday",
    kind: "file organizing",
    timeoutSec: 150,
    files: logs,
    prompt: (dir) => `Archive old logs in ${dir}/logs: every .log file whose name date is before 2026-11-01 moves to logs/archive/YYYY-MM/ (the month from its name, e.g. logs/archive/2026-10/). Logs dated 2026-11-01 or later stay where they are, as do non-log files. Don't delete, compress or edit anything. ${ONLY(dir)}`,
    check(dir, run) {
      const files = listFiles(dir, "logs");
      const changed = contentKept(dir, Object.entries(logsTarget));
      return score([
        check("exact archive layout", eq(files, Object.keys(logsTarget).sort()), files.join(", ")),
        check("contents preserved", changed.length === 0, changed.join(", ")),
      ], run);
    },
    reference: (dir) => { for (const to of Object.keys(logsTarget)) { const from = `logs/${to.split("/").pop()}`; if (from !== to) move(dir, from, to); } },
  },
  {
    id: "day-fix-doc-links",
    category: "everyday",
    kind: "doc repair",
    timeoutSec: 180,
    files: docs,
    prompt: (dir) => `Some files in ${dir}/docs were renamed (see ${dir}/RENAMES.txt) and now several links between the docs are broken. Fix every broken relative link in docs/ so it points at the renamed file. Keep the link text and any #anchor, leave external links alone, and don't rename or move any file. ${ONLY(dir)}`,
    check(dir, run) {
      const now = linkAudit(dir);
      const start = (() => { const m = {}; for (const [rel, body] of Object.entries(docs)) if (rel.endsWith(".md")) m[rel] = [...body.matchAll(LINK)].map((x) => `${x[1]}|${x[2].includes("#") ? x[2].split("#")[1] : ""}|${/^https?:/.test(x[2]) ? x[2] : ""}`); return m; })();
      const files = listFiles(dir);
      return score([
        check("every relative link resolves", now.broken.length === 0, now.broken.join(" ; ")),
        check("link text, anchors and external links preserved", isDeepStrictEqual(now.shape, start), "a link was dropped or changed"),
        check("no files renamed or moved", eq(files, Object.keys(docs).sort()), files.join(", ")),
      ], run);
    },
    reference: (dir) => {
      const fix = (s) => s.replaceAll("](guide/usage.md", "](guide/using-the-app.md").replaceAll("](setup.md", "](getting-started.md").replaceAll("](../setup.md", "](../getting-started.md").replaceAll("](./setup.md", "](./getting-started.md");
      for (const rel of Object.keys(docs).filter((f) => f.endsWith(".md"))) writeFiles(dir, { [rel]: fix(read(dir, rel)) });
    },
  },
];
