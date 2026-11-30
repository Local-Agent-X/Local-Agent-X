#!/usr/bin/env node
// The version the signed desktop update feed publishes, and the check that the
// feed never goes backwards. This file is the only place the rule lives; the
// rolling installer workflow calls it and reads its result everywhere else.
//
// Why: an installed app updates itself only when the feed's version is higher
// than its own (electron-updater compares semver). The feed published whatever
// desktop/package.json said, and that changed only when someone edited it, so
// every build in between replaced the feed's files under the same number and
// no installed app took it (seven weeks in 2026, then again for ten days).
//
// The rule: major.minor come from desktop/package.json, so a hand bump to 0.6.0
// still means what it says. The patch is the number of commits in the build's
// history that touched a path the workflow rebuilds for (COUNTED_PATHS). A push
// that triggers a build has one more such commit than any build before it, so
// its number is higher; a re-run of the same commit gets the same number. The
// patch written in desktop/package.json is not used.
//
// The number is stamped into the build's own checkout, never committed: the
// in-app source update treats a changed desktop/package.json as a dependency
// change (src/update-git-prepare.ts, src/update-extracted-validation.ts).
//
//   node scripts/desktop-feed-version.mjs plan            number this build, check it against the feed
//   node scripts/desktop-feed-version.mjs stamp [version] write it into desktop/package.json + lock
//   node scripts/desktop-feed-version.mjs guard <built latest.yml>...   refuse a feed that would go backwards

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { DESKTOP_FEED_ROOT, parseMetadata } from "./installer/desktop-package.mjs";
import { fetchWithRetry } from "./installer/download.mjs";

/**
 * The paths a commit must touch to number a build. The workflow's push trigger
 * is this same list (test/desktop-feed-version.test.ts holds the two together):
 * a path that rebuilds without counting would publish the same number twice.
 */
export const COUNTED_PATHS = [
  "installer/**",
  "scripts/install-common.mjs",
  "scripts/installer/**",
  "scripts/build-mac-installer.sh",
  "scripts/package-signed-mac-update.mjs",
  "scripts/fetch-electron-bundle.mjs",
  "scripts/desktop-feed-version.mjs",
  "desktop/package.json",
  "desktop/package-lock.json",
  "desktop/src/**",
  "desktop/build/**",
  "desktop/native/**",
  "scripts/linux-desktop-smoke/**",
  ".github/workflows/installer-rolling.yml",
];

export const PUBLISHING_REF = "refs/heads/main";
export const FEED_METADATA = ["latest.yml", "latest-mac.yml", "latest-linux.yml"];
/** Metadata that may be missing from the feed: a platform not published yet.
 *  Linux publishes only once LINUX_DESKTOP_PUBLISH is on (installer-rolling.yml).
 *  Windows and macOS have always been on the feed, so their metadata missing is
 *  a failure, never a first build. */
export const MAY_BE_UNPUBLISHED = ["latest-linux.yml"];

// A Windows file version is four 16-bit numbers; electron-builder writes ours into one.
const LARGEST_VERSION_PART = 65535;
const THREE_PART_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function parts(version) {
  const match = THREE_PART_VERSION.exec(version);
  if (!match) throw new Error(`"${version}" is not a major.minor.patch version.`);
  return match.slice(1).map(Number);
}

function compare(left, right) {
  const a = parts(left);
  const b = parts(right);
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/** major.minor of `base`, with the commit count as the patch. */
export function feedVersion(base, count) {
  const [major, minor] = parts(base);
  if (!Number.isInteger(count) || count < 1) throw new Error(`A build needs a positive commit count, got ${count}.`);
  if (count > LARGEST_VERSION_PART) {
    throw new Error(`Commit count ${count} does not fit a Windows version part (${LARGEST_VERSION_PART}). Raise major.minor in desktop/package.json and change the rule in scripts/desktop-feed-version.mjs.`);
  }
  return `${major}.${minor}.${count}`;
}

function runGit(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf-8" }).trim();
}

/** `dir/**` in the workflow's glob is the directory itself to git. */
function pathspec(path) {
  return `:(literal)${path.replace(/\/\*\*$/, "")}`;
}

/**
 * Commits in HEAD's whole history that touched a counted path. --full-history
 * keeps the count a function of which commits are in the history: git's default
 * walk drops one side of a merge, and this repository has merges, so adding a
 * merge could otherwise lower the number.
 */
export function countedCommits(repoRoot, git = runGit) {
  if (git(repoRoot, ["rev-parse", "--is-shallow-repository"]) !== "false") {
    throw new Error("This checkout does not hold the whole history, so its commits cannot be counted. Check out with fetch-depth: 0.");
  }
  const count = Number(git(repoRoot, ["rev-list", "--count", "--full-history", "HEAD", "--", ...COUNTED_PATHS.map(pathspec)]));
  if (!Number.isInteger(count) || count < 1) throw new Error(`git counted ${count} commits for the desktop build paths.`);
  return count;
}

export function versionForCheckout(repoRoot, git = runGit) {
  const base = JSON.parse(readFileSync(join(repoRoot, "desktop", "package.json"), "utf-8")).version;
  return feedVersion(base, countedCommits(repoRoot, git));
}

/**
 * May a build at `built` replace a feed at `published`? Every platform has to
 * carry the same number. Lower than what is published is refused: installed
 * apps would see nothing new, and the files behind the number they already
 * hold would change. The same number is a re-run of the same commit and
 * replaces the feed in place, as every build did before.
 */
export function judgeFeed({ built, published }) {
  const builds = [...new Set(built)];
  if (builds.length !== 1) return { ok: false, message: `The platforms disagree on the version to publish: ${built.join(", ")}.` };
  const version = builds[0];
  const highest = published.reduce((top, each) => (compare(each, top) > 0 ? each : top));
  const order = compare(version, highest);
  if (order < 0) {
    return { ok: false, message: `Refusing to publish ${version}: the feed is already at ${highest}. A build numbered lower is an older commit, a rewritten history or a shallow checkout.` };
  }
  if (order === 0) return { ok: true, message: `${version} is already published; this build replaces it in place (a re-run of the same commit).` };
  return { ok: true, message: `${version} is higher than the published ${highest}.` };
}

/** What a run does once it has its number. Only main publishes: a branch's count is not main's. */
export function planRun({ ref, dryRun }) {
  if (dryRun) return { publish: false };
  if (ref !== PUBLISHING_REF) {
    throw new Error(`Only ${PUBLISHING_REF} publishes the desktop feed; this run is on ${ref}. Run it with dry_run to see its number.`);
  }
  return { publish: true };
}

/**
 * The version each platform's published metadata carries. Only metadata in
 * MAY_BE_UNPUBLISHED may be missing (404): that platform has not been
 * published yet, so it is left out and the others decide. Any other missing
 * metadata, or any other failure, fails the run.
 */
export async function publishedVersions({ fetchImpl = globalThis.fetch, retryDelayMs } = {}) {
  const versions = [];
  const unpublished = [];
  for (const name of FEED_METADATA) {
    const url = `${DESKTOP_FEED_ROOT}/${name}`;
    const response = await fetchWithRetry(url, { fetchImpl, init: { redirect: "follow" }, retryDelayMs });
    if (response.status === 404 && MAY_BE_UNPUBLISHED.includes(name)) {
      unpublished.push(url);
      continue;
    }
    if (!response.ok) throw new Error(`Could not read the published feed (${response.status}) at ${url}.`);
    versions.push(parseMetadata(await response.text()).version);
  }
  for (const url of unpublished) console.log(`[desktop-feed-version] ${url} is not published yet; this build is its first.`);
  return versions;
}

/** Write `version` into the checkout's desktop package and its lock, as `npm version` would. */
export function stampVersion(desktopDir, version) {
  parts(version);
  const write = (name, change) => {
    const path = join(desktopDir, name);
    const json = JSON.parse(readFileSync(path, "utf-8"));
    change(json);
    writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`, "utf-8");
  };
  write("package.json", (pkg) => { pkg.version = version; });
  write("package-lock.json", (lock) => {
    lock.version = version;
    if (lock.packages?.[""]) lock.packages[""].version = version;
  });
}

function report(lines) {
  for (const line of lines) console.log(`[desktop-feed-version] ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `- ${line}`).join("\n")}\n`);
}

async function plan(repoRoot) {
  const version = versionForCheckout(repoRoot);
  const verdict = judgeFeed({ built: [version], published: await publishedVersions() });
  const dryRun = process.env.DRY_RUN === "true";
  const { publish } = verdict.ok ? planRun({ ref: process.env.GITHUB_REF || "", dryRun }) : { publish: false };
  report([
    `This build is ${version}.`,
    verdict.message,
    dryRun ? "Dry run: nothing is built, signed or published." : `Publishing: ${publish ? "yes" : "no"}.`,
  ]);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\npublish=${publish}\n`);
  return verdict.ok;
}

async function guard(files) {
  if (files.length === 0) throw new Error("guard needs the built feed metadata files.");
  const built = files.map((file) => parseMetadata(readFileSync(resolve(file), "utf-8")).version);
  const verdict = judgeFeed({ built, published: await publishedVersions() });
  report([verdict.message]);
  return verdict.ok;
}

async function main([command, ...rest]) {
  const repoRoot = process.cwd();
  if (command === "plan") return plan(repoRoot);
  if (command === "guard") return guard(rest);
  if (command === "stamp") {
    const version = rest[0] || process.env.FEED_VERSION || "";
    stampVersion(join(repoRoot, "desktop"), version);
    report([`desktop/package.json and its lock are stamped ${version} for this build.`]);
    return true;
  }
  throw new Error("usage: desktop-feed-version.mjs plan | stamp [version] | guard <built metadata>...");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (ok) => { process.exitCode = ok ? 0 : 1; },
    (error) => { console.error(`[desktop-feed-version] ${error.message}`); process.exitCode = 1; },
  );
}
