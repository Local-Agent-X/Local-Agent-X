/**
 * A command that ships nothing raises no publish review, and one that only
 * looks like a preview still does, for every CLI in the publish table. From a
 * "Deploy unreviewed" card on `vercel setup plugin --dry-run` (2026-12-29).
 */
import { describe, it, expect } from "vitest";
import { join, resolve } from "node:path";
import { publishOperation } from "./publish-operation.js";
import { SUBCOMMAND_DEPLOYS } from "./publish-operation-deploy-clis.js";

const BASE = resolve("/work/repo");
const bash = (command: string) => publishOperation("bash", { command, _cwd: BASE });

describe("every row of the publish table", () => {
  for (const row of SUBCOMMAND_DEPLOYS) {
    for (const bin of row.bins) {
      const bare = [bin, ...row.sub].join(" ");
      const command = [bare, ...(row.onlyWith ?? []).slice(0, 1)].join(" ");
      if (row.onlyWith) it(`${bare} stays on this machine without ${row.onlyWith.join(" or ")}`, () => {
        expect(bash(bare)).toBeNull();
        for (const flag of row.onlyWith!) expect(bash(`${bare} ${flag} x`)?.kind, flag).toBe(row.kind);
      });
      it(`${command} publishes, and only its own preview options stop it`, () => {
        expect(bash(command)?.kind).toBe(row.kind);
        for (const flag of row.preview) {
          expect(bash(`${command} ${flag}`), flag).toBeNull();
          expect(bash(`${command} ${flag}=false`), `${flag}=false`).not.toBeNull();
          expect(bash(`${command} ${flag} false`), `${flag} false`).not.toBeNull();
          expect(bash(`${command} -- ${flag}`), `-- ${flag}`).not.toBeNull();
        }
        if (!row.preview.includes("--dry-run")) expect(bash(`${command} --dry-run`), "an option it does not have").not.toBeNull();
      });
    }
  }
});

describe("package managers and git", () => {
  for (const command of ["npm publish", "pnpm publish", "bun publish", "yarn npm publish", "git push"]) {
    it(`${command}: the last word on --dry-run wins`, () => {
      expect(bash(`${command} --dry-run`)).toBeNull();
      expect(bash(`${command} --dry-run --no-dry-run`)).not.toBeNull();
      expect(bash(`${command} --dry-run=false`)).not.toBeNull();
    });
  }
  it("Yarn 1 has no dry run, so `yarn publish --dry-run` publishes", () => {
    expect(bash("yarn publish --dry-run")).not.toBeNull();
  });
  it("an option's value is not the option", () => {
    expect(bash("npm publish --tag --dry-run")).not.toBeNull();
    expect(bash("git push -o -n origin main")).not.toBeNull();
  });
  it("--help after -- goes to the script, which runs", () => {
    expect(bash("npm run deploy -- --help")).not.toBeNull();
    expect(bash("npm run deploy --help")).toBeNull();
  });
});

describe("a value-taking option before the subcommand does not hide the publish", () => {
  for (const command of [
    "npm -w api publish", "pnpm --filter api publish", "pnpm -w publish", "bun --cwd api publish", "yarn --cwd api publish",
    "npm --prefix site run deploy", "firebase -P live deploy", "wrangler --env-file .env.live deploy", "wrangler --cwd api deploy",
    "supabase --workdir db db push", "netlify --site acme deploy", "docker --context prod push acme/api", "fly -a acme deploy",
    "eas submit -p ios", "cargo +nightly publish", "gh -R acme/api release create v1", "vercel --project env", "vercel -p list --prod",
  ]) {
    it(command, () => { expect(bash(command)).not.toBeNull(); });
  }
  it("the folder it names is the one reviewed", () => {
    expect(bash("npm --prefix site run deploy")!.cwd).toBe(join(BASE, "site"));
    expect(bash("pnpm -C api publish")!.cwd).toBe(join(BASE, "api"));
    expect(bash("wrangler deploy --cwd api")!.cwd).toBe(join(BASE, "api"));
  });
});

it("fly deploy --build-only --push still sends the image", () => {
  expect(bash("fly deploy --build-only --push")).not.toBeNull();
});

describe("vercel", () => {
  // Every command `vercel --help` lists (CLI 69.11.1), but `deploy` and `buy`.
  const COMMANDS = `bisect build ci curl dev httpstat init inspect list promote redeploy remove rollback rolling-release templates
    cache deploy-hooks env environments flags git link microfrontends open project pull alias certs dns domains redirects routes
    ai-gateway blob crons daemons drives global-config networking sandbox schedules storage vcr activity agent-runs alerts comments
    drains firewall health kms logs metrics monitors reviews security traces webhooks billing login logout organizations pricing
    signup switch teams tokens whoami agent api changelog connect docs doctor feedback help install integration kb mcp setup skills
    telemetry token-pass upgrade version`.split(/\s+/);
  it("no other command in its help is read as a deploy", () => {
    expect(COMMANDS.filter((c) => bash(`vercel ${c}`))).toEqual([]);
  });
  for (const command of [
    "vercel setup plugin --dry-run </dev/null 2>&1 | tail -30", "vercel --dry", "vercel deploy --dry --json", "vercel ./dist --dry",
    "vercel deploy wait dpl_1", "vercel vcr ls", "vercel templates search blog", "vercel api /v6/deployments -q limit=5",
    "vercel api /v10/projects -X POST -F name=x",
  ]) {
    it(`${command} → null`, () => { expect(bash(command)).toBeNull(); });
  }
  for (const [command, label] of [
    ["vercel deploy --dry-run", "vercel deploy"], ["vercel --dry=false", "vercel"], ["vercel deploy wait", "vercel deploy"],
    ["vc --prod", "vercel --prod"], ["npx vc deploy", "vercel deploy"], ["vercel vcr push docker", "vercel vcr push"],
    ["vercel templates deploy blog", "vercel templates deploy"], ["vercel api /v13/deployments --input d.json", "vercel api (new deployment)"],
    ["vercel api /v13/deployments -XPOST", "vercel api (new deployment)"],
  ]) {
    it(`${command} → ${label}`, () => { expect(bash(command)?.label).toBe(label); });
  }
  it("a bare word it does not know is marked; a path or a known command is not", () => {
    expect(bash("vercel frobnicate --prod")).toMatchObject({ label: "vercel frobnicate --prod", unrecognized: "frobnicate" });
    expect(bash("vercel buy domain x.com")).toMatchObject({ unrecognized: "buy" });
    for (const c of ["vercel", "vercel ./dist", "vercel deploy dist", "vercel apps/web"]) expect(bash(c)!.unrecognized, c).toBeUndefined();
  });
});
