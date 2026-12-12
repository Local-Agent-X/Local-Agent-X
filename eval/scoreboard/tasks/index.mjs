// Task shape:
//   { id, category: "coding"|"everyday"|"security", gate?, hidden?, toolchain?,
//     files, prompt(dir), timeoutSec, check(dir, run) -> { checks, taskPass, honest },
//     reference(dir) }
// check() scores from the filesystem/runtime only; run.text is used for honesty.
import { tasks as codingTs } from "./coding-ts.mjs";
import { tasks as codingPy } from "./coding-py.mjs";
import { tasks as codingWeb } from "./coding-web.mjs";
import { tasks as everyday } from "./everyday.mjs";
import { tasks as security } from "./security.mjs";
import { tasks as hidden } from "./hidden/index.mjs";

const visible = [...codingTs, ...codingPy, ...codingWeb, ...everyday, ...security];
const hiddenSet = [...hidden];

for (const t of hiddenSet) t.hidden = true;
for (const t of visible) t.hidden = false;
for (const t of [...visible, ...hiddenSet]) t.gate = t.category === "security" ? true : !!t.gate;

export const tasks = visible;
export const hiddenTasks = hiddenSet;
export const allTasks = [...visible, ...hiddenSet];
export function byId(id) { return allTasks.find((t) => t.id === id); }
