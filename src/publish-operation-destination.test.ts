// Two deploys to different places never look like one, and an exit code is taken as
// a deploy's own only when nothing in the command can hide it.
import { describe, expect, it } from "vitest";
import { publishOperations } from "./publish-operation.js";

const destination = (command: string) => publishOperations("bash", { command, _cwd: "/repo" })[0]!.destination!;

describe("whether exit code 0 proves the deploy worked", () => {
  it.each([
    "npm run deploy", "cd apps/web && npm run deploy", "npm run build && npm run deploy 2>&1", "npm run deploy && curl -s https://x.test",
    "echo start; npm run deploy", "set -o pipefail; npm run deploy 2>&1 | tail -5", "set -euo pipefail && npm run deploy | tail -5 && echo ok",
  ])("yes: %s", (command) => expect(destination(command).provenByExit).toBe(true));

  it.each([
    'npm run deploy 2>&1 | tail -40; echo "deploy exit ${PIPESTATUS[0]}"', "npm run deploy | tail -5", "npm run deploy; echo done", "npm run deploy\necho done",
    "npm run deploy || true", "npm test || npm run deploy", "npm run deploy &", "! npm run deploy", "if npm run deploy; then echo ok; fi",
    "bash -c 'npm run deploy; true'", "set -o pipefail; npm run deploy | tail; echo done",
  ])("no: %s", (command) => expect(destination(command).provenByExit).toBe(false));
});

describe("which deploys go to the same place", () => {
  const same = (a: string, b: string) => destination(a).id === destination(b).id;

  it.each([
    ["npm run deploy 2>&1 | tail -4", "npm run deploy"],
    ["npx wrangler pages deploy . --project-name site --commit-hash abc", "wrangler pages deploy . --project-name site --commit-hash=def"],
    ["vercel --prod --yes --token one", "vercel --prod --token two"],
  ])("%s = %s", (a, b) => expect(same(a, b)).toBe(true));

  it.each([
    ["cd apps/web && npm run deploy", "cd apps/api && npm run deploy"],
    ["wrangler deploy --env staging", "wrangler deploy"],
    ["firebase deploy -P test", "firebase deploy -P live"],
    ["vercel --prod", "vercel"],
    ["STAGE=test npm run deploy", "npm run deploy"],
    ["npm publish --tag beta", "npm publish"],
  ])("%s ≠ %s", (a, b) => expect(same(a, b)).toBe(false));

  it("keeps no token in the id", () => expect(destination("vercel --prod -t sekret").id).not.toContain("sekret"));
});
