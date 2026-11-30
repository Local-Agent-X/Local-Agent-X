// The runtime compile (package.json `build:runtime`): TypeScript's compiler,
// run in this process, so the heap `node --max-old-space-size` gives this
// script is the compiler's (test/build-runtime-heap.test.ts). Arguments pass
// through to tsc.
//
// TypeScript is found the way node finds any package, walking up from here.
// A git worktree has no node_modules of its own and borrows the checkout's
// above it; a script line naming node_modules/typescript by path failed
// every build there with "Cannot find module".

import { createRequire } from "node:module";

createRequire(import.meta.url)("typescript/lib/tsc.js");
