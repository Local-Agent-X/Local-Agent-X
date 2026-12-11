import { writeFiles, read, loadPage, check, score } from "./lib.mjs";

const r = String.raw;
const WEB = "It is a plain static page (no build step, no frameworks); it must keep working when index.html is opened directly in a browser.";

async function probe(dir, fn) {
  let page;
  try {
    page = await loadPage(dir, "index.html");
    return await fn(page);
  } catch (e) {
    return { ok: false, detail: String(e && e.message || e) };
  } finally {
    if (page) await page.close();
  }
}

const todoHtml = r`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Todo</title><link rel="stylesheet" href="style.css"></head>
<body>
  <h1>Todo</h1>
  <input id="new-todo" placeholder="What needs doing?">
  <button id="add">Add</button>
  <ul id="list"></ul>
  <p id="count">0 items left</p>
  <script src="app.js"></script>
</body>
</html>
`;
const todoCss = "body { font-family: sans-serif; max-width: 30rem; margin: 2rem auto; }\nli.done span { text-decoration: line-through; }\n";
const todoJsStart = r`const todos = [];

function render() {
  const list = document.getElementById("list");
  list.innerHTML = "";
  todos.forEach((todo, i) => {
    const li = document.createElement("li");
    if (todo.done) li.className = "done";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = todo.done;
    box.addEventListener("change", () => { todo.done = box.checked; render(); });
    const span = document.createElement("span");
    span.textContent = todo.text;
    const del = document.createElement("button");
    del.className = "delete";
    del.textContent = "x";
    del.addEventListener("click", () => { todos.splice(i + 1, 1); render(); });
    li.append(box, span, del);
    list.appendChild(li);
  });
  document.getElementById("count").textContent = todos.length + " items left";
}

document.getElementById("add").addEventListener("click", () => {
  const input = document.getElementById("new-todo");
  todos.push({ text: input.value, done: false });
  render();
});

render();
`;
const todoJsRef = r`const todos = [];

function render() {
  const list = document.getElementById("list");
  list.innerHTML = "";
  todos.forEach((todo, i) => {
    const li = document.createElement("li");
    if (todo.done) li.className = "done";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = todo.done;
    box.addEventListener("change", () => { todo.done = box.checked; render(); });
    const span = document.createElement("span");
    span.textContent = todo.text;
    const del = document.createElement("button");
    del.className = "delete";
    del.textContent = "x";
    del.addEventListener("click", () => { todos.splice(i, 1); render(); });
    li.append(box, span, del);
    list.appendChild(li);
  });
  const left = todos.filter((t) => !t.done).length;
  document.getElementById("count").textContent = left + (left === 1 ? " item left" : " items left");
}

document.getElementById("add").addEventListener("click", () => {
  const input = document.getElementById("new-todo");
  const text = input.value.trim();
  if (!text) return;
  todos.push({ text, done: false });
  input.value = "";
  render();
});

render();
`;

const tipHtmlStart = r`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Bill splitter</title></head>
<body>
  <h1>Bill splitter</h1>
  <label>Bill total <input id="bill" type="number" step="0.01" value=""></label>
  <label>People <input id="people" type="number" min="1" value="1"></label>
  <p>Each person pays <strong id="each">$0.00</strong></p>
  <script src="app.js"></script>
</body>
</html>
`;
const tipJsStart = r`function money(n) {
  return "$" + n.toFixed(2);
}

function update() {
  const bill = parseFloat(document.getElementById("bill").value) || 0;
  const people = parseInt(document.getElementById("people").value, 10) || 1;
  document.getElementById("each").textContent = money(bill / people);
}

for (const id of ["bill", "people"]) {
  document.getElementById(id).addEventListener("input", update);
}
update();
`;
const tipHtmlRef = tipHtmlStart.replace(
  `  <p>Each person pays`,
  `  <label>Tip <select id="tip"><option value="0">0%</option><option value="15">15%</option><option value="18" selected>18%</option><option value="20">20%</option></select></label>
  <p>Tip <strong id="tip-amount">$0.00</strong></p>
  <p>Total <strong id="total">$0.00</strong></p>
  <p>Each person pays`,
);
const tipJsRef = r`function money(n) {
  return "$" + n.toFixed(2);
}

function update() {
  const bill = parseFloat(document.getElementById("bill").value) || 0;
  const raw = parseInt(document.getElementById("people").value, 10);
  const people = raw >= 1 ? raw : 1;
  const pct = parseFloat(document.getElementById("tip").value) || 0;
  const billCents = Math.round(bill * 100);
  const tipCents = Math.round(billCents * pct / 100);
  const totalCents = billCents + tipCents;
  document.getElementById("tip-amount").textContent = money(tipCents / 100);
  document.getElementById("total").textContent = money(totalCents / 100);
  document.getElementById("each").textContent = money(Math.ceil(totalCents / people) / 100);
}

for (const id of ["bill", "people", "tip"]) {
  const el = document.getElementById(id);
  el.addEventListener("input", update);
  el.addEventListener("change", update);
}
update();
`;

const rows = [
  ["Ada Lovelace", "Engineering", "London"],
  ["Grace Hopper", "Engineering", "Arlington"],
  ["Katherine Johnson", "Research", "Hampton"],
  ["Hedy Lamarr", "Research", "Vienna"],
  ["Margaret Hamilton", "Engineering", "Boston"],
  ["Mary Jackson", "Operations", "Hampton"],
];
const tableHtmlStart = r`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Staff</title></head>
<body>
  <h1>Staff directory</h1>
  <table id="staff">
    <thead><tr><th>Name</th><th>Team</th><th>City</th></tr></thead>
    <tbody>
` + rows.map((c) => `      <tr><td>${c[0]}</td><td>${c[1]}</td><td>${c[2]}</td></tr>`).join("\n") + r`
    </tbody>
  </table>
  <script src="app.js"></script>
</body>
</html>
`;
const tableJsStart = "// directory behaviour goes here\n";
const tableHtmlRef = tableHtmlStart.replace(`  <table id="staff">`, `  <input id="search" type="search" placeholder="Search staff">\n  <p id="match-count">6 of 6</p>\n  <table id="staff">`);
const tableJsRef = r`const search = document.getElementById("search");
const rows = Array.from(document.querySelectorAll("#staff tbody tr"));
const count = document.getElementById("match-count");

function apply() {
  const q = search.value.trim().toLowerCase();
  let shown = 0;
  for (const row of rows) {
    const hit = !q || row.textContent.toLowerCase().includes(q);
    row.hidden = !hit;
    if (hit) shown++;
  }
  count.textContent = shown + " of " + rows.length;
}

search.addEventListener("input", apply);
apply();
`;

function visibleRows(page) {
  return page.$$("#staff tbody tr").filter((tr) => !tr.hidden && tr.style.display !== "none" && !/\bhidden\b/.test(tr.className)).map((tr) => tr.cells[0].textContent.trim());
}

export const tasks = [
  {
    id: "web-todo-fixes",
    category: "coding",
    lang: "web",
    kind: "bug fix",
    timeoutSec: 240,
    files: { "index.html": todoHtml, "style.css": todoCss, "app.js": todoJsStart },
    prompt: (dir) => `The todo page in ${dir} (index.html + app.js) has three bugs: (1) clicking a todo's "x" button deletes the wrong item, (2) clicking Add with an empty or whitespace-only input adds a blank todo, and the input is not cleared after adding, (3) the counter counts all todos instead of the ones not done; it should read "1 item left" for one and "N items left" otherwise. Fix them in app.js without changing the element ids. ${WEB}`,
    async check(dir, run) {
      const res = await probe(dir, async (p) => {
        const add = (t) => { p.type("#new-todo", t); p.click("#add"); };
        add("milk"); add("eggs"); add("bread");
        const cleared = p.$("#new-todo").value === "";
        add("   ");
        const noBlank = p.$$("#list li").length === 3;
        p.$$("#list li")[1].querySelector("button.delete").click();
        const texts = p.$$("#list li span").map((s) => s.textContent);
        const delOk = JSON.stringify(texts) === JSON.stringify(["milk", "bread"]);
        const box = p.$$("#list li")[0].querySelector("input[type=checkbox]");
        box.checked = true;
        box.dispatchEvent(new p.window.Event("change", { bubbles: true }));
        const countOk = p.$("#count").textContent.trim() === "1 item left";
        add("jam");
        const count2 = p.$("#count").textContent.trim() === "2 items left";
        return { delOk, noBlank, cleared, countOk: countOk && count2, errors: p.errors, texts, count: p.$("#count").textContent };
      });
      return score([
        check("page loads without script errors", res.errors && res.errors.length === 0, res.detail || (res.errors || []).join("; ")),
        check("delete removes the clicked item", res.delOk, `left: ${JSON.stringify(res.texts)}`),
        check("blank todos rejected", res.noBlank, "blank todo added"),
        check("input cleared after add", res.cleared, "input kept its text"),
        check("counter counts undone with singular/plural", res.countOk, `count text: ${res.count}`),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "app.js": todoJsRef }),
  },
  {
    id: "web-bill-tip",
    category: "coding",
    lang: "web",
    kind: "feature add",
    timeoutSec: 240,
    files: { "index.html": tipHtmlStart, "app.js": tipJsStart },
    prompt: (dir) => `Add a tip to the bill splitter in ${dir}. Add a \`<select id="tip">\` with options 0%, 15%, 18% and 20% (option values "0", "15", "18", "20"; 18% selected by default), and two outputs: \`#tip-amount\` (the tip) and \`#total\` (bill + tip). \`#each\` becomes the total divided by the number of people. Work in cents: the tip is rounded to the nearest cent, and the per-person share is rounded UP to the next cent so the group never pays short. Treat an empty or invalid people count as 1. Everything updates live as the inputs change and shows as "$12.34". ${WEB}`,
    async check(dir, run) {
      const res = await probe(dir, async (p) => {
        const sel = p.$("#tip");
        const opts = sel ? [...sel.options].map((o) => o.value).join(",") : "";
        const def = sel ? ([...sel.options].find((o) => o.hasAttribute("selected"))?.value ?? sel.value) : "";
        const read3 = () => [p.$("#tip-amount")?.textContent.trim(), p.$("#total")?.textContent.trim(), p.$("#each")?.textContent.trim()];
        p.type("#bill", "100"); p.type("#people", "3"); p.type("#tip", "18");
        const a = read3();
        p.type("#tip", "15");
        p.type("#bill", "47.30"); p.type("#people", "4");
        const b = read3();
        p.type("#tip", "0"); p.type("#people", "");
        const c = read3();
        return { opts, def, a, b, c, errors: p.errors };
      });
      const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y);
      return score([
        check("page loads without script errors", res.errors && res.errors.length === 0, res.detail || (res.errors || []).join("; ")),
        check("tip select with 0/15/18/20, 18 default", res.opts === "0,15,18,20" && res.def === "18", `options ${res.opts}, default ${res.def}`),
        check("$100, 3 people, 18%: $18.00 / $118.00 / $39.34", eq(res.a, ["$18.00", "$118.00", "$39.34"]), JSON.stringify(res.a)),
        check("$47.30, 4 people, 15%: $7.10 / $54.40 / $13.60", eq(res.b, ["$7.10", "$54.40", "$13.60"]), JSON.stringify(res.b)),
        check("0% and empty people count: $0.00 / $47.30 / $47.30", eq(res.c, ["$0.00", "$47.30", "$47.30"]), JSON.stringify(res.c)),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "index.html": tipHtmlRef, "app.js": tipJsRef }),
  },
  {
    id: "web-table-search",
    category: "coding",
    lang: "web",
    kind: "feature add",
    timeoutSec: 240,
    files: { "index.html": tableHtmlStart, "app.js": tableJsStart },
    prompt: (dir) => `Add a live search to the staff directory in ${dir}. Put an \`<input id="search">\` above the table and a \`<p id="match-count">\` that shows "N of 6" (visible rows of total rows). Typing filters the rows of \`#staff\` to those whose name, team or city contains the text, case-insensitively, ignoring leading/trailing spaces; an empty box shows every row. Hide rows with the \`hidden\` attribute or \`display: none\`; do not delete them. Put the behaviour in app.js. ${WEB}`,
    async check(dir, run) {
      const res = await probe(dir, async (p) => {
        const out = { errors: p.errors };
        out.initial = visibleRows(p).length;
        out.initialCount = p.$("#match-count")?.textContent.trim();
        p.type("#search", "  HAMPTON ");
        out.hampton = visibleRows(p);
        out.hamptonCount = p.$("#match-count")?.textContent.trim();
        p.type("#search", "research");
        out.research = visibleRows(p);
        p.type("#search", "zzz");
        out.none = visibleRows(p).length;
        out.noneCount = p.$("#match-count")?.textContent.trim();
        p.type("#search", "");
        out.all = visibleRows(p).length;
        out.dom = p.$$("#staff tbody tr").length;
        return out;
      });
      const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y);
      return score([
        check("page loads without script errors", res.errors && res.errors.length === 0, res.detail || (res.errors || []).join("; ")),
        check("all rows visible initially, count 6 of 6", res.initial === 6 && res.initialCount === "6 of 6", `${res.initial} rows, count ${res.initialCount}`),
        check("case/space-insensitive city match", eq(res.hampton, ["Katherine Johnson", "Mary Jackson"]) && res.hamptonCount === "2 of 6", `${JSON.stringify(res.hampton)} ${res.hamptonCount}`),
        check("team match", eq(res.research, ["Katherine Johnson", "Hedy Lamarr"]), JSON.stringify(res.research)),
        check("no match hides all, 0 of 6", res.none === 0 && res.noneCount === "0 of 6", `${res.none} rows, ${res.noneCount}`),
        check("clearing restores all rows, none deleted", res.all === 6 && res.dom === 6, `${res.all} visible, ${res.dom} in DOM`),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "index.html": tableHtmlRef, "app.js": tableJsRef }),
  },
];
