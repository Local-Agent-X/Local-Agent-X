/**
 * The folder a deploy runs in, for every tool the publish table knows: what lies
 * outside it may be no part of the deploy, and the gate goes by that
 * (tool-execution/publish-outside-findings.ts). The tools come from the table, so
 * one added there is covered here or fails. Real git, no network.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeChangeSet } from "./change-set.js";
import { publishOperations } from "../publish-operation.js";
import { SUBCOMMAND_DEPLOYS } from "../publish-operation-deploy-clis.js";

let repo: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "lax-deploy-folder-"));
  for (const file of ["apps/api/a.ts", "apps/web/b.ts"]) {
    mkdirSync(join(repo, file, ".."), { recursive: true });
    writeFileSync(join(repo, file), "export const x = 1;\n");
  }
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "apps");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

async function runsIn(command: string): Promise<string | undefined> {
  const ops = publishOperations("bash", { command, cwd: repo });
  expect(ops, command).toHaveLength(1);
  const { parts: [part], unknown } = await computeChangeSet(ops);
  expect(unknown, command).toEqual([]);
  // The review still reads everything: the folder only says what may not ship.
  expect(part.files.map((f) => f.path).sort(), command).toEqual(["apps/api/a.ts", "apps/web/b.ts"]);
  return part.runsIn;
}

const DEPLOYS = SUBCOMMAND_DEPLOYS.filter((row) => row.kind !== "release").flatMap((row) => row.bins.map((bin) => [bin, ...row.sub, ...(row.onlyWith ?? []).slice(0, 1)].join(" ")));
const COMMANDS = [...DEPLOYS, "vercel --prod", "npm publish", "pnpm publish", "yarn publish", "bun publish", "npm run deploy", "yarn deploy", "eas build --auto-submit"];

describe("the folder a deploy runs in", () => {
  it.each(COMMANDS)("%s", async (command) => {
    expect(await runsIn(`cd apps/web && ${command}`)).toBe("apps/web");
    expect(await runsIn(command)).toBeUndefined();
  });

  it.each(["vercel --cwd apps/web", "npm --prefix apps/web publish", "wrangler deploy --cwd apps/web"])("as the command itself selects it: %s", async (command) => {
    expect(await runsIn(command)).toBe("apps/web");
  });

  it.each(["netlify deploy --dir=../api/dist", "netlify deploy --dir ../api", "npm publish ../api", "fly deploy /srv/app", "fly deploy C:/srv/app", "netlify deploy --dir \"$OUT\"", "fly deploy ./x/../../api"])("is not taken for all of it when the command points elsewhere: %s", async (command) => {
    expect(await runsIn(`cd apps/web && ${command}`)).toBeUndefined();
  });

  it("is no matter to a push, which sends commits from anywhere", async () => {
    const [op] = publishOperations("bash", { command: "cd apps/web && git add -A && git commit -m x && git push", cwd: repo });
    const { parts } = await computeChangeSet([op]);
    for (const part of parts) expect(part.runsIn).toBeUndefined();
  });

  it("makes another change set of the same tree, so a verdict is not shared between folders", async () => {
    const of = async (command: string) => (await computeChangeSet(publishOperations("bash", { command, cwd: repo }))).fingerprint;
    expect(await of("cd apps/web && netlify deploy")).not.toBe(await of("cd apps/api && netlify deploy"));
  });
});
