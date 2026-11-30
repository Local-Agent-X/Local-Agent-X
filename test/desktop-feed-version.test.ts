// An installed desktop app updates itself only when the signed feed's version is
// higher than its own. The feed used to publish whatever desktop/package.json
// said, so builds that changed the app replaced the feed's files under an
// unchanged number and no installed app took them. The number is now worked out
// from the build's history (scripts/desktop-feed-version.mjs); these tests hold
// the rule, the check that the feed never goes backwards, and the workflow's
// use of both.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COUNTED_PATHS,
  FEED_METADATA,
  MAY_BE_UNPUBLISHED,
  PUBLISHING_REF,
  countedCommits,
  feedVersion,
  judgeFeed,
  planRun,
  publishedVersions,
  stampVersion,
  versionForCheckout,
} from "../scripts/desktop-feed-version.mjs";
import { DESKTOP_FEED_ROOT } from "../scripts/installer/desktop-package.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repository whose first commit holds desktop/package.json at `base`. */
function repo(base = "0.5.13"): string {
  const root = mkdtempSync(join(tmpdir(), "lax-feed-version-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "feed@example.com");
  git(root, "config", "user.name", "Feed");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.autocrlf", "false");
  commit(root, "desktop/package.json", JSON.stringify({ name: "desktop", version: base }, null, 2));
  return root;
}

function commit(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
  git(root, "add", "-A");
  git(root, "commit", "-qm", `change ${file}`);
}

describe("the version a build publishes", () => {
  it("keeps major.minor from the package and takes its patch from the commit count", () => {
    expect(feedVersion("0.5.13", 399)).toBe("0.5.399");
    // A hand bump of major.minor still means what it says, and outranks every 0.5 build.
    expect(feedVersion("0.6.0", 400)).toBe("0.6.400");
  });

  it("refuses a base or a count it cannot make a version from", () => {
    expect(() => feedVersion("0.5", 4)).toThrow(/major\.minor\.patch/);
    expect(() => feedVersion("0.5.13-beta", 4)).toThrow(/major\.minor\.patch/);
    expect(() => feedVersion("0.5.13", 0)).toThrow(/positive commit count/);
    expect(() => feedVersion("0.5.13", 1.5)).toThrow(/positive commit count/);
    // A Windows file version part is 16 bits: fail in the build, not in the installer.
    expect(feedVersion("0.5.13", 65535)).toBe("0.5.65535");
    expect(() => feedVersion("0.5.13", 65536)).toThrow(/does not fit a Windows version part/);
  });

  it("goes up with every commit that touches a path the workflow rebuilds for, and only those", () => {
    const root = repo();
    expect(versionForCheckout(root)).toBe("0.5.1");
    commit(root, "desktop/src/main.ts", "export {};\n");
    expect(versionForCheckout(root)).toBe("0.5.2");
    commit(root, "installer/Services/Thing.cs", "// installer\n");
    expect(versionForCheckout(root)).toBe("0.5.3");
    commit(root, "src/server.ts", "export {};\n");
    commit(root, "desktop/README.md", "not shipped\n");
    expect(versionForCheckout(root)).toBe("0.5.3");
    commit(root, "scripts/installer/step.mjs", "export {};\n");
    expect(versionForCheckout(root)).toBe("0.5.4");
  });

  it("never goes down when a merge joins the history, whichever side the merge keeps", () => {
    const root = repo();
    commit(root, "desktop/src/a.ts", "a\n");
    git(root, "checkout", "-q", "-b", "side");
    commit(root, "notes.md", "side work\n");
    git(root, "checkout", "-q", "main");
    commit(root, "desktop/src/b.ts", "b\n");
    commit(root, "desktop/src/c.ts", "c\n");
    const before = countedCommits(root);
    expect(before).toBe(4);
    // A merge that keeps the side branch's tree. git's default walk follows
    // only the parent the merge matches, so it would stop seeing main's two
    // later desktop commits and count fewer than before the merge.
    git(root, "checkout", "-q", "side");
    git(root, "merge", "-q", "--no-ff", "-s", "ours", "main", "-m", "merge main, keeping side");
    expect(Number(git(root, "rev-list", "--count", "HEAD", "--", "desktop"))).toBeLessThan(before);
    expect(countedCommits(root)).toBeGreaterThanOrEqual(before);
  });

  it("refuses to count a checkout that does not hold the whole history", () => {
    const origin = repo();
    commit(origin, "desktop/src/a.ts", "a\n");
    commit(origin, "desktop/src/b.ts", "b\n");
    const shallow = mkdtempSync(join(tmpdir(), "lax-feed-shallow-"));
    roots.push(shallow);
    git(shallow, "clone", "-q", "--depth", "1", pathToFileURL(origin).href, ".");
    expect(() => versionForCheckout(shallow)).toThrow(/whole history/);
  });
});

describe("the feed never goes backwards", () => {
  const published = ["0.5.13", "0.5.13"];

  it("publishes a higher version", () => {
    expect(judgeFeed({ built: ["0.5.399", "0.5.399"], published })).toMatchObject({ ok: true });
    // Numbers, not text: 0.5.9 is lower than 0.5.13 and 0.5.100 is higher.
    expect(judgeFeed({ built: ["0.5.100"], published })).toMatchObject({ ok: true });
    expect(judgeFeed({ built: ["0.6.1"], published: ["0.5.9000"] })).toMatchObject({ ok: true });
  });

  it("refuses a lower version, against the highest any platform has published", () => {
    expect(judgeFeed({ built: ["0.5.9", "0.5.9"], published })).toMatchObject({ ok: false });
    const verdict = judgeFeed({ built: ["0.5.20"], published: ["0.5.13", "0.5.21"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("already at 0.5.21");
  });

  it("lets a re-run of the same commit replace its own version, and says so", () => {
    const verdict = judgeFeed({ built: ["0.5.13", "0.5.13"], published });
    expect(verdict.ok).toBe(true);
    expect(verdict.message).toContain("already published");
  });

  it("refuses platforms that built different versions", () => {
    expect(judgeFeed({ built: ["0.5.399", "0.5.400"], published })).toMatchObject({ ok: false });
  });

  it("reads what is published from every platform's metadata, and fails when it cannot", async () => {
    const metadata = (version: string) => `version: ${version}\nfiles:\n  - url: a.exe\n    sha512: ${Buffer.alloc(64).toString("base64")}\n`;
    const published: Record<string, string> = { "latest.yml": "0.5.13", "latest-mac.yml": "0.5.14", "latest-linux.yml": "0.5.15" };
    const asked: string[] = [];
    const fetchImpl = async (url: string) => {
      asked.push(url);
      return new Response(metadata(published[url.slice(url.lastIndexOf("/") + 1)]));
    };
    expect(FEED_METADATA).toEqual(["latest.yml", "latest-mac.yml", "latest-linux.yml"]);
    expect(await publishedVersions({ fetchImpl })).toEqual(["0.5.13", "0.5.14", "0.5.15"]);
    expect(asked).toEqual(FEED_METADATA.map((name) => `${DESKTOP_FEED_ROOT}/${name}`));

    await expect(publishedVersions({ fetchImpl: async () => new Response("gone", { status: 404 }) }))
      .rejects.toThrow(/Could not read the published feed \(404\)/);
    await expect(publishedVersions({ fetchImpl: async () => new Response("<html>") }))
      .rejects.toThrow(/no valid version/);
  });

  it("counts a platform with no metadata yet as not published, and any other failure as a failure", async () => {
    const metadata = (version: string) => `version: ${version}\nfiles:\n  - url: a.AppImage\n    sha512: ${Buffer.alloc(64).toString("base64")}\n`;
    const linuxAnswers = (response: () => Response) => async (url: string) =>
      (url.endsWith("/latest-linux.yml") ? response() : new Response(metadata("0.5.13")));
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    // Linux before its first build: the others decide.
    expect(await publishedVersions({ fetchImpl: linuxAnswers(() => new Response("Not Found", { status: 404 })) }))
      .toEqual(["0.5.13", "0.5.13"]);
    await expect(publishedVersions({ fetchImpl: linuxAnswers(() => new Response("busy", { status: 503 })), retryDelayMs: 0 }))
      .rejects.toThrow(/Could not read the published feed \(503\) at .*latest-linux\.yml/);
  });

  it.each(["latest.yml", "latest-mac.yml"])("fails when %s is missing: only Linux may be unpublished", async (missing) => {
    expect(MAY_BE_UNPUBLISHED).toEqual(["latest-linux.yml"]);
    const metadata = `version: 0.5.13\nfiles:\n  - url: a.exe\n    sha512: ${Buffer.alloc(64).toString("base64")}\n`;
    const fetchImpl = async (url: string) =>
      (url.endsWith(`/${missing}`) ? new Response("Not Found", { status: 404 }) : new Response(metadata));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(publishedVersions({ fetchImpl, retryDelayMs: 0 }))
      .rejects.toThrow(new RegExp(`Could not read the published feed \\(404\\) at .*/${missing.replace(".", "\\.")}\\.$`));
    expect(log).not.toHaveBeenCalled();
  });

  it("refuses a Linux build numbered lower than any platform's feed, Linux's own included", () => {
    expect(judgeFeed({ built: ["0.5.20", "0.5.20", "0.5.20"], published: ["0.5.19", "0.5.19", "0.5.21"] }))
      .toMatchObject({ ok: false, message: expect.stringContaining("already at 0.5.21") });
    expect(judgeFeed({ built: ["0.5.21", "0.5.21", "0.5.21"], published: ["0.5.19", "0.5.19", "0.5.21"] }))
      .toMatchObject({ ok: true });
    expect(judgeFeed({ built: ["0.5.22", "0.5.22", "0.5.22"], published: ["0.5.21", "0.5.21"] }))
      .toMatchObject({ ok: true });
    // The Linux job built a different number from the other two.
    expect(judgeFeed({ built: ["0.5.22", "0.5.22", "0.5.23"], published: ["0.5.21"] })).toMatchObject({ ok: false });
  });
});

describe("what a run does with its number", () => {
  it("publishes from main, and nothing in a dry run", () => {
    expect(planRun({ ref: PUBLISHING_REF, dryRun: false })).toEqual({ publish: true });
    expect(planRun({ ref: PUBLISHING_REF, dryRun: true })).toEqual({ publish: false });
    expect(planRun({ ref: "refs/heads/some-branch", dryRun: true })).toEqual({ publish: false });
  });

  it("refuses to publish from a branch: its count is not main's", () => {
    expect(() => planRun({ ref: "refs/heads/some-branch", dryRun: false })).toThrow(/Only refs\/heads\/main publishes/);
  });

  it("stamps the version into the build's package and lock, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "lax-feed-stamp-"));
    roots.push(root);
    const pkg = { name: "desktop", version: "0.5.13", dependencies: { "electron-updater": "6.6.2" } };
    const lock = { name: "desktop", version: "0.5.13", lockfileVersion: 3, packages: { "": { name: "desktop", version: "0.5.13" }, "node_modules/x": { version: "1.0.0" } } };
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
    writeFileSync(join(root, "package-lock.json"), JSON.stringify(lock));

    stampVersion(root, "0.5.399");

    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf-8"))).toEqual({ ...pkg, version: "0.5.399" });
    expect(JSON.parse(readFileSync(join(root, "package-lock.json"), "utf-8"))).toEqual({
      ...lock, version: "0.5.399", packages: { ...lock.packages, "": { name: "desktop", version: "0.5.399" } },
    });
    expect(() => stampVersion(root, "")).toThrow(/major\.minor\.patch/);
  });
});

describe("the rolling installer workflow numbers its build with that rule", () => {
  const workflow = readFileSync(resolve(".github/workflows/installer-rolling.yml"), "utf8").replace(/\r\n/g, "\n");
  const job = (name: string): string => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    expect(start, `the workflow has a ${name} job`).toBeGreaterThanOrEqual(0);
    const next = workflow.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/);
    return next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
  };

  it("rebuilds for exactly the paths the number counts", () => {
    const trigger = workflow.slice(workflow.indexOf("on:"), workflow.indexOf("\npermissions:"));
    const paths = [...trigger.matchAll(/^ {6}- "([^"]+)"$/gm)].map((match) => match[1]);
    expect(paths.sort()).toEqual([...COUNTED_PATHS].sort());
  });

  it("works the number out once, from the whole history, before any platform builds", () => {
    const number = job("number-build");
    expect(number).toContain("fetch-depth: 0");
    expect(number).toContain("run: node scripts/desktop-feed-version.mjs plan");
    expect(number).toContain("DRY_RUN: ${{ inputs.dry_run }}");
    expect(number).toContain("version: ${{ steps.number.outputs.version }}");
    expect(number).toContain("publish: ${{ steps.number.outputs.publish }}");
    expect(workflow.indexOf("\n  number-build:")).toBeLessThan(workflow.indexOf("\n  build-windows-rolling:"));
  });

  it.each([
    ["build-windows-rolling", "electron-builder --win", "needs: number-build\n"],
    ["build-macos-rolling", "electron-builder --mac", "needs: number-build\n"],
    // Linux builds only once the test gate has passed.
    ["build-linux-rolling", "electron-builder --linux", "needs: [number-build, gate-tests]\n"],
  ])("%s stamps that number before it builds, and reads no other", (name, build, needs) => {
    const platform = job(name);
    const stamp = platform.indexOf("run: node scripts/desktop-feed-version.mjs stamp");
    expect(platform).toContain(needs);
    expect(platform).toContain("FEED_VERSION: ${{ needs.number-build.outputs.version }}");
    expect(stamp).toBeGreaterThanOrEqual(0);
    expect(stamp).toBeLessThan(platform.indexOf("npm ci"));
    expect(stamp).toBeLessThan(platform.indexOf(build));
    // The version is never passed to electron-builder on the side: it comes from the stamped file.
    expect(platform).not.toContain("extraMetadata");
  });

  it("builds, tests and publishes nothing for a dry run or a refused number", () => {
    for (const name of ["build-windows-rolling", "build-macos-rolling", "build-linux-rolling", "gate-tests"]) {
      expect(job(name), name).toContain("if: needs.number-build.outputs.publish == 'true'");
    }
    // Windows and macOS publish when their builds and the tests pass; Linux
    // is not among what they wait for.
    expect(job("publish-rolling")).toContain("needs: [build-windows-rolling, build-macos-rolling, gate-tests]\n");
    // Linux publishes after them, only when the repository says so.
    const linux = job("publish-linux");
    expect(linux).toMatch(/needs: \[publish-rolling, build-linux-rolling[\],]/);
    expect(linux).toContain("if: vars.LINUX_DESKTOP_PUBLISH == 'true'\n");
    expect(workflow).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}dry_run:\n[\s\S]*? {8}type: boolean\n {8}default: false\n/);
  });

  it("checks the built feed against the published one before it writes either release", () => {
    const guarded = (publish: string, before: string) => {
      const guard = publish.indexOf("node scripts/desktop-feed-version.mjs guard");
      expect(guard).toBeGreaterThan(publish.indexOf("uses: actions/download-artifact@"));
      expect(guard).toBeLessThan(publish.indexOf(before));
      return publish.slice(guard, publish.indexOf("\n      - name:", guard));
    };
    const windowsAndMac = guarded(job("publish-rolling"), "uses: softprops/action-gh-release@");
    for (const name of ["latest.yml", "latest-mac.yml"]) {
      expect(windowsAndMac).toMatch(new RegExp(`\\n {10}dist/[a-z-]+/desktop/release/${name.replace(".", "\\.")}(\\n|$)`));
    }
    expect(windowsAndMac).not.toContain("latest-linux.yml");
    expect(guarded(job("publish-linux"), "gh release upload")).toContain("guard dist/linux-desktop-rolling/latest-linux.yml");
    expect(FEED_METADATA).toEqual(["latest.yml", "latest-mac.yml", "latest-linux.yml"]);
  });
});
