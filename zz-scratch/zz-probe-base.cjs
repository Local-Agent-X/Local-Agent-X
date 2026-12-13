const fs = require("fs");
const os = require("os");
const path = require("path");
const dir = path.join(os.homedir(), ".lax", "merge-gate");
for (const f of fs.readdirSync(dir)) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  if (!d.results) { console.log(f, JSON.stringify(d)); continue; }
  console.log("whole-file ids:", d.results.filter(([id]) => id.endsWith(" (file)")).map(([id, o]) => `${o} ${id}`));
  console.log("exit-code ids:", d.results.filter(([id]) => !id.includes(" > ")).map(([id, o]) => `${o} ${id}`));
  for (const file of ["test/named-files-seam.test.ts", "test/synthetic-sessions.test.ts", "src/data-lineage/path-command-session-taint.test.ts", "src/tools/android-tools/shell-emulator-hint.test.ts"]) {
    const ids = d.results.filter(([id]) => id.startsWith(file + " > "));
    const odd = ids.map(([id], i) => (/lax-home-|lax-worktrees|named-files-seam-/.test(id) ? i : -1)).filter((i) => i >= 0);
    console.log(file, "tests:", ids.length, "positions naming a temp folder or checkout:", odd.join(","));
  }
}
