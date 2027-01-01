/**
 * A deploy tool's command is reviewed, known to ship nothing, or asked about:
 * never passed unseen. `wrangler pages deployment create` was (2027-01-01).
 */
import { describe, expect, it } from "vitest";
import { publishOperation } from "./publish-operation.js";
import { isUnder, SHIPS_NOTHING } from "./publish-known-commands.js";
import { SUBCOMMAND_DEPLOYS } from "./publish-operation-deploy-clis.js";

const bash = (command: string) => publishOperation("bash", { command, _cwd: process.cwd() });
const TOOLS = Object.keys(SHIPS_NOTHING);

describe.each(TOOLS)("%s", (bin) => {
  const ships = SUBCOMMAND_DEPLOYS.filter((row) => row.bins.includes(bin)).map((row) => row.sub.join(" "));

  it("no entry that ships nothing covers a command that ships", () => {
    expect(SHIPS_NOTHING[bin].filter((entry) => ships.some((s) => isUnder(s, entry)))).toEqual([]);
  });

  it("is silent for every command known to ship nothing, with options and arguments", () => {
    for (const entry of SHIPS_NOTHING[bin]) {
      for (const command of [entry, `${entry} some-name`, `${entry} --unlisted-option value`]) expect(bash(`${bin} ${command}`), command).toBeNull();
    }
  });

  it("is silent for the tool alone, its version, its help, and a group alone", () => {
    for (const rest of ["", "--version", "--help", "frobnicate --help"]) expect(bash(`${bin} ${rest}`), rest).toBeNull();
    const groups = [...SHIPS_NOTHING[bin], ...ships].filter((c) => /[ :]/.test(c)).map((c) => c.split(/[ :]/)[0]).filter((g) => !ships.includes(g));
    for (const group of groups) expect(bash(`${bin} ${group}`), group).toBeNull();
  });

  it("marks a command on neither list, at the top or inside a group that ships", () => {
    expect(bash(`${bin} frobnicate --now`)).toMatchObject({ unknownCommand: `${bin} frobnicate` });
    for (const command of ships.filter((c) => / /.test(c))) {
      const sibling = `${bin} ${command.split(" ").slice(0, -1).join(" ")} frobnicate`;
      expect(bash(sibling), sibling).toMatchObject({ unknownCommand: sibling });
    }
  });
});

it.each([
  "wrangler pages deployment create ./dist", "wrangler versions upload", "wrangler preview", "fly launch", "fly m run .",
  "eas deploy --prod", "firebase hosting:channel:deploy beta", "supabase config push",
])("%s is a known deploy, and is reviewed", (command) => {
  expect(bash(command)).toMatchObject({ kind: "deploy" });
  expect(bash(command)!.unknownCommand).toBeUndefined();
});

it("another name of `wrangler pages deploy` is reviewed by the folder it uploads, as that is", () => {
  expect(bash("wrangler pages deployment create ./dist")!.uploads).toEqual({ tool: "wrangler", directory: "./dist" });
});

it.each(["eas update:list", "eas build --platform ios", "eas build --unlisted ios", "wrangler preview delete x", "fly machines list", "supabase migration up", "netlify api listSites", "wrangler d1 migrations apply db --local"])("%s ships nothing", (command) => {
  expect(bash(command)).toBeNull();
});

it.each(["netlify api createSiteDeploy --data x", "netlify api uploadDeployFile", "eas update:frobnicate", "wrangler --unlisted v deploy"])("%s is not passed unseen", (command) => {
  expect(bash(command)).not.toBeNull();
});

it.each(["cargo nextest run", "docker compose up", "gh issue list"])("a tool anyone adds commands to is not asked about: %s", (command) => {
  expect(bash(command)).toBeNull();
});
