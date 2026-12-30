import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildRollingSource, buildRollingPointer, removedFiles, REMOVED_FILES_LIST, ROLLING_POINTER_ASSET } from "../scripts/build-rolling-source.mjs";
// The REAL verifier the in-app updater runs. Importing it (not a copy) is the
// whole point: this test proves the PUBLISH side (build-rolling-source) emits
// exactly what the VERIFY side (ota-update) accepts — the cross-seam contract
// that was the open gap. If either side drifts, this fails.
import { assertSha256 } from "../src/ota-update.js";
import { parseRollingPointer, ROLLING_POINTER_ASSET as CLIENT_POINTER_ASSET } from "../src/ota-rolling-pointer.js";
import { resolveTarBinaries } from "../src/ota-extract.js";
import { leftoverPaths, REMOVED_FILES_LIST as CLIENT_REMOVED_FILES_LIST } from "../src/update-leftovers.js";

// `git archive` needs a real commit; HEAD always exists in the repo under test.
const sha = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();

let outDir: string;
let built: ReturnType<typeof buildRollingSource>;

beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), "rolling-source-"));
  const desktopDist = join(outDir, "desktop-dist");
  mkdirSync(desktopDist, { recursive: true });
  writeFileSync(join(desktopDist, "main.js"), "// compiled desktop fixture\n");
  built = buildRollingSource(sha, outDir, { desktopDistDir: desktopDist, requireDesktopDist: true });
});

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

describe("rolling-source publish ⟷ verify contract", () => {
  it("names the asset exactly as the app resolves it (lax-source-<full-sha>.tar.gz)", () => {
    // The app builds this name from the GitHub commits API `sha` (full 40 chars)
    // — any divergence and the verified path silently never matches.
    expect(built.assetName).toBe(`lax-source-${sha}.tar.gz`);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("the published sidecar passes the real assertSha256 over the published bytes", () => {
    const buf = readFileSync(built.assetPath);
    const sidecar = readFileSync(built.sidecarPath, "utf-8");
    // Must not throw — this is the exact call ota-update.downloadMainTarball makes.
    expect(() => assertSha256(buf, sidecar)).not.toThrow();
  });

  it("writes the sidecar in sha256sum format (hash + two spaces + filename)", () => {
    const sidecar = readFileSync(built.sidecarPath, "utf-8");
    expect(sidecar).toBe(`${built.hash}  ${built.assetName}\n`);
    expect(built.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("assertSha256 REJECTS a tampered asset (the guard actually bites)", () => {
    const buf = readFileSync(built.assetPath);
    const tampered = Buffer.from(buf);
    tampered[tampered.length - 1] ^= 0xff; // flip the last byte
    const sidecar = readFileSync(built.sidecarPath, "utf-8");
    expect(() => assertSha256(tampered, sidecar)).toThrow(/checksum mismatch/);
  });

  it("packs one top-level prefix so applyUpdate's --strip-components=1 lands the source root, with the desktop overlay, no node_modules and no links", () => {
    // The extractor half (applyUpdate -> extractTarball) is proven in src/ota-update.test.ts against single-prefix tarballs.
    const prefix = `lax-source-${sha}`;
    // Relative archive name: GNU tar reads the colon in an absolute Windows
    // path as a remote rsh host.
    const tar = (mode: string, ...members: string[]) =>
      execFileSync(resolveTarBinaries()[0], [mode, built.assetName, ...members], {
        cwd: outDir,
        encoding: "utf-8",
        maxBuffer: 64 * 1024 * 1024,
      });

    const entries = tar("tzf").trim().split(/\r?\n/);
    expect(entries.every((entry) => entry.startsWith(`${prefix}/`))).toBe(true);
    expect(entries).toContain(`${prefix}/package.json`);
    expect(entries).toContain(`${prefix}/desktop/dist/main.js`);
    expect(entries.some((entry) => entry.startsWith(`${prefix}/node_modules/`))).toBe(false);

    expect(tar("xzOf", `${prefix}/desktop/dist/main.js`)).toBe("// compiled desktop fixture\n");
    expect(JSON.parse(tar("xzOf", `${prefix}/${CLIENT_REMOVED_FILES_LIST}`))).toEqual({ schemaVersion: 1, files: removedFiles(sha) });

    // A non-admin Windows user's bsdtar cannot create a symlink, so one entry
    // would break the update there; the source tree has no reason to carry hard
    // links either. bsdtar and GNU tar both print a symlink's mode as "l…" and a
    // hard link's as "h…". The verbose listing must cover every entry, or an
    // empty one would pass.
    const verbose = tar("tvzf").trim().split(/\r?\n/);
    expect(verbose).toHaveLength(entries.length);
    expect(verbose.filter((line) => /^[lh]/.test(line))).toEqual([]);
  });

  it("refuses a short / malformed sha (won't publish an asset the app can't address)", () => {
    expect(() => buildRollingSource(sha.slice(0, 12), outDir)).toThrow(/40-char commit sha/);
  });

  it("refuses publication when the required desktop build is absent", () => {
    expect(() => buildRollingSource(sha, outDir, {
      desktopDistDir: join(outDir, "missing-desktop-dist"),
      requireDesktopDist: true,
    })).toThrow(/required desktop build is missing/);
  });

  it("the publisher compiles desktop before requiring it in the update asset", () => {
    const workflow = readFileSync(resolve(".github/workflows/rolling-source.yml"), "utf-8");
    const installRoot = workflow.indexOf("Install dependencies");
    const compile = workflow.indexOf("npx tsc --noEmitOnError");
    const packageAsset = workflow.indexOf("--require-desktop-dist");
    expect(installRoot).toBeGreaterThan(-1);
    expect(compile).toBeGreaterThan(installRoot);
    expect(packageAsset).toBeGreaterThan(compile);
  });
});

describe("removed-files list: publish ⟷ update contract", () => {
  it("names every file a commit no longer has, at each version it had, so the updater removes exactly those", async () => {
    expect(REMOVED_FILES_LIST).toBe(CLIENT_REMOVED_FILES_LIST);
    const root = mkdtempSync(join(tmpdir(), "removed-files-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(join(repo, "src"), { recursive: true });
      const identity = ["user.name=t", "user.email=t@example.com", "core.autocrlf=false", "commit.gpgsign=false", "core.hooksPath="];
      const git = (...args: string[]) =>
        execFileSync("git", [...identity.flatMap((setting) => ["-c", setting]), ...args], { cwd: repo, encoding: "utf-8" }).trim();
      const commit = (files: Record<string, string | null>) => {
        for (const [path, content] of Object.entries(files)) {
          if (content === null) rmSync(join(repo, path));
          else writeFileSync(join(repo, path), content);
        }
        git("add", "-A");
        git("commit", "-q", "-m", "x");
        return git("rev-parse", "HEAD");
      };
      git("init", "-q");
      commit({ "src/kept.ts": "kept", "src/gone é.ts": "one", "src/back.ts": "back", "src/moved.ts": "moved" });
      const removing = commit({ "src/gone é.ts": "two", "src/back.ts": null });
      const head = commit({ "src/gone é.ts": null, "src/back.ts": "back", "src/moved.ts": null, "src/new-place.ts": "moved" });

      expect(Object.keys(removedFiles(removing, repo))).toEqual(["src/back.ts"]);
      const files = removedFiles(head, repo) as Record<string, string[]>;
      expect(Object.keys(files)).toEqual(["src/gone é.ts", "src/moved.ts"]);
      expect(files["src/gone é.ts"]).toHaveLength(2);

      const install = join(root, "install");
      const update = join(root, "update");
      for (const dir of [install, update]) mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(update, REMOVED_FILES_LIST), JSON.stringify({ schemaVersion: 1, files }));
      writeFileSync(join(install, "src/gone é.ts"), "one");
      writeFileSync(join(install, "src/moved.ts"), "changed here");
      writeFileSync(join(install, "src/kept.ts"), "kept");
      expect(await leftoverPaths(update, install)).toEqual([join("src", "gone é.ts")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("rolling-pointer publish ⟷ verify contract", () => {
  // The pointer is what makes "only CI-proven commits reach users" true. If the
  // publisher and the client disagree on its NAME or SHAPE, the client 404s and
  // every install silently stops updating — so both sides are asserted here
  // against the real modules, not copies.
  it("publisher and client agree on the asset name", () => {
    expect(ROLLING_POINTER_ASSET).toBe(CLIENT_POINTER_ASSET);
  });

  it("the published pointer parses with the real client parser", () => {
    const { pointerPath, pointer } = buildRollingPointer(sha, "feat(x): a subject line", outDir);
    const parsed = parseRollingPointer(readFileSync(pointerPath, "utf-8"));
    expect(parsed.commit).toBe(sha);
    expect(parsed.commit).toBe(pointer.commit);
    expect(parsed.subject).toBe("feat(x): a subject line");
  });

  it("keeps only the first line of a multi-line commit message", () => {
    const message = ["fix: headline", "", "body paragraph"].join("\n");
    const { pointerPath } = buildRollingPointer(sha, message, outDir);
    expect(parseRollingPointer(readFileSync(pointerPath, "utf-8")).subject).toBe("fix: headline");
  });

  it("refuses to publish a pointer to a short / malformed sha", () => {
    expect(() => buildRollingPointer(sha.slice(0, 12), "x", outDir)).toThrow(/40-char commit sha/);
  });
});

describe("rolling-source workflow — publish order is the safety property", () => {
  const workflow = readFileSync(resolve(".github/workflows/rolling-source.yml"), "utf-8");

  // Ordering IS the guarantee. Build proves the commit; the asset upload makes
  // it downloadable; only then may the pointer name it. Any other order can
  // publish a pointer to a commit that is unproven or unfetchable — which is
  // how a broken push reached every installed client at once.
  it("builds BEFORE it packages or publishes anything", () => {
    // Match the executed `run:` lines, not the prose above them — a header
    // comment mentioning the script is not a publish step.
    const build = workflow.indexOf("run: npm run build");
    const pack = workflow.indexOf("run: node scripts/build-rolling-source.mjs");
    expect(build).toBeGreaterThan(-1);
    expect(pack).toBeGreaterThan(build);
  });

  it("runs a build that covers the one the updater gates candidates with", () => {
    // validateExtractedUpdate → gateBuildAtAsync(…, script). If CI ran a
    // narrower command than the client, a commit could pass here and still be
    // rejected on every client — the exact failure this workflow exists to
    // prevent. The client runs the compile only (build:runtime; the static
    // checks already ran here), so CI's `npm run build` must run that same
    // script as part of itself. Read the real call and scripts so the two sides
    // cannot drift silently.
    const validation = readFileSync(resolve("src/update-extracted-validation.ts"), "utf-8");
    const script = validation.match(/gateBuildAtAsync\(\s*extractDir,\s*undefined,\s*"([^"]+)"\)/);
    expect(script, "validateExtractedUpdate no longer passes a literal build script").not.toBeNull();
    expect(script![1]).toBe("build:runtime");
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf-8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toContain(`npm run ${script![1]}`);
    expect(workflow).toContain("run: npm run build");
  });

  it("uploads the source asset BEFORE advancing the pointer", () => {
    const upload = workflow.indexOf("gh release upload rolling \"$asset\"");
    const advance = workflow.indexOf("Advance the verified pointer");
    expect(upload).toBeGreaterThan(-1);
    expect(advance).toBeGreaterThan(upload);
  });

  it("decides each pointer move with the tested verdict script", () => {
    expect(workflow).toContain('node scripts/rolling-pointer-advance.mjs "$current" "$sha"');
  });

  it("checks out full history, without which the ancestor proof cannot run", () => {
    expect(workflow).toContain("fetch-depth: 0");
  });

  // The filter held "\\." in a jq string, which jq refuses; the failure was hidden and
  // nothing was pruned for six months, until the release was full and refused the upload.
  it("prunes before it uploads, with a filter jq can parse and a failure that stops the job", () => {
    const prune = workflow.slice(workflow.indexOf("- name: Prune old source assets"), workflow.indexOf("- name: Publish the asset + sidecar"));
    const filter = prune.match(/test\("([^"]+)"\)/)?.[1] ?? "";
    // A jq string takes JSON's escapes and no others.
    const pattern = new RegExp(JSON.parse(`"${filter}"`) as string);
    const commit = "7e831288dd02ca29ac1eda8f51fff71531d996c9";
    expect(pattern.test(`lax-source-${commit}.tar.gz`)).toBe(true);
    for (const kept of [`lax-source-${commit}.tar.gz.sha256`, `lax-source-${commit}xtarxgz`, "rolling-source-latest.json", "Install.Local.Agent.X.Mac.Installer.dmg"]) {
      expect(pattern.test(kept)).toBe(false);
    }
    expect(prune).toContain("names=$(gh release view rolling");
    expect(prune).not.toMatch(/^\s*mapfile .*< <\(/m);
  });

  it("never prunes the asset the pointer currently names", () => {
    expect(workflow).toContain("it is the published pointer target");
  });
});
