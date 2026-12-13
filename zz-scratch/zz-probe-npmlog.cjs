// The npm ci that was cut off at 600s: what its log says it was doing last.
const fs = require("fs");
const os = require("os");
const path = require("path");
const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "npm-cache", "_logs");
const f = fs.readdirSync(dir).filter((n) => n.startsWith("2026-12-13T09_05_58"))[0];
const lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean);
console.log(f, lines.length, "lines; first:", lines.slice(0, 6).map((l) => l.slice(0, 160)).join("\n  "));
const kinds = {};
for (const l of lines) { const k = l.split(" ").slice(1, 3).join(" "); kinds[k] = (kinds[k] || 0) + 1; }
console.log(kinds);
console.log("--- lines naming a script or a wait ---");
for (const l of lines.filter((x) => /info run|postinstall|preinstall|prepare|lock|EBUSY|EPERM|retry|timeout/i.test(x)).slice(-30)) console.log("  " + l.slice(0, 220));
console.log("--- last 12 lines ---");
for (const l of lines.slice(-12)) console.log("  " + l.slice(0, 220));
