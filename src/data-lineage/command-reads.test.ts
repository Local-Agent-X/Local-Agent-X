// The credential files a command reads, placed where the shell will open them.
// Judged as written, `cat .env` in a project's own folder named none.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const shell = vi.hoisted(() => ({ kind: "bash" as "bash" | "powershell" }));
vi.mock("../tools/shell-env.js", async (original) => ({
  ...(await original<typeof import("../tools/shell-env.js")>()),
  resolveWindowsShell: () => ({ kind: shell.kind, path: shell.kind }),
}));
const { filesReadByCommand, MAX_COMMAND_READ, sensitivePathsReadByCommand, isPlacedPath } = await import("./command-reads.js");

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "command-reads-"));
  mkdirSync(join(root, "sub", ".aws"), { recursive: true });
  for (const f of [".env", ".env.local", "notes.txt", "sub/.env", "sub/.aws/credentials"]) writeFileSync(join(root, f), "A=1\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const reads = (command: string) => sensitivePathsReadByCommand(command, root);
const at = (...parts: string[]) => resolve(root, ...parts);

describe("a credential file named by a path relative to the shell's folder", () => {
  it.each([
    "cat .env", "cat ./.env", "cat sub/../.env", `cat ".env"`, "cat '.env'", "type .env", "more .env", "less .env", "head -n 5 .env", "tail .env",
    "Get-Content .env", "gc .env", "Get-Content -Path .env", "Get-Content -Path:.env", "Get-Content .\\.env", "Get-Content .env | Select-String KEY",
    "cat < .env", "< .env cat", "sed -n 1,5p .env", "grep KEY .env", "awk '{print}' .env", "sort .env", "base64 .env", "cat notes.txt .env",
    "bash -c 'cat .env'", "cmd /c type .env", "powershell -Command Get-Content .env", "(cat .env)", "{ cat .env; }", "echo $(cat .env)", "echo `cat .env`", "x=$(<.env)",
    "export $(grep -v '^#' .env | xargs)", "source .env && npm test", ". .env; npm test", "node --env-file=.env app.js", "docker compose --env-file .env config",
    "dd if=.env", "F=.env; cat $F", "cat $PWD/.env", "cat $(pwd)/.env", "ls && cat .env",
  ])("%s", (command) => expect(reads(command)).toEqual([at(".env")]));

  // PowerShell opens `.\.env` as `./.env` on every system; Node's own path
  // rules split on a backslash on Windows alone, and placed a file named `.\.env`.
  it("a cmdlet's backslash ends a folder's name on every system", () => {
    for (const platform of [process.platform, "linux", "darwin"]) {
      vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
      try {
        for (const command of ["Get-Content sub\\.env", "gc sub\\.env", `pwsh -c "Get-Content sub\\.env"`, "Select-String KEY sub\\.env", "Get-Content -Path sub\\.env"]) {
          expect(reads(command), `${command} on ${platform}`).toEqual([at("sub", ".env")]);
        }
      } finally { vi.unstubAllGlobals(); }
    }
  });

  it.runIf(process.platform !== "win32")("a backslash in a word bash hands a program is not a folder's end", () => {
    expect(reads("cat sub\\.env")).not.toContain(at("sub", ".env"));
  });

  it("follows a cd to the folder the command runs in", () => {
    for (const command of ["cd sub && cat .env", "cd ./sub; cat .env", `cd "${root.replace(/\\/g, "/")}/sub" && cat .env`, "(cd sub && cat .env)", "bash -c 'cd sub && cat .env'"]) {
      expect(reads(command), command).toEqual([at("sub", ".env")]);
    }
    expect(reads("cd sub/.aws && cat credentials")).toEqual([at("sub", ".aws", "credentials")]);
  });

  it("names every file a list or a pattern does", () => {
    expect(reads("cat .env .env.local")).toEqual([at(".env"), at(".env.local")]);
    expect(reads("Get-Content .env,.env.local").sort()).toEqual([at(".env"), at(".env.local")]);
    expect(reads("cat .env{,.local}").sort()).toEqual([at(".env"), at(".env.local")]);
    expect(reads("cat .env*").sort()).toEqual([at(".env"), at(".env.local")]);
    expect(reads("cat .e*").sort()).toEqual([at(".env"), at(".env.local")]);
  });

  afterEach(() => { vi.unstubAllEnvs(); });
  it("expands the home folder however it is spelled", () => {
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, at("sub"));
    for (const home of ["~", "$HOME", "${HOME}", "$env:USERPROFILE", "%USERPROFILE%"]) {
      expect(reads(`cat ${home}/.aws/credentials`), home).toEqual([at("sub", ".aws", "credentials")]);
      // Nothing there: the shell's home may be another, so it is not placed.
      expect(reads(`cat ${home}/.ssh/id_rsa`), home).toEqual([`${home}/.ssh/id_rsa`]);
    }
  });
});

describe("a file it cannot place is still a credential file, and says so", () => {
  it.each(["cat $APP/.env", `cd "$APP" && cat .env`, "cd $X/.aws && cat credentials", "git show HEAD:.env", "scp box:.env -"])("%s", (command) => {
    const found = reads(command);
    expect(found).toHaveLength(1);
    expect(isPlacedPath(found[0])).toBe(false);
  });
});

describe.runIf(process.platform === "win32")("each Windows shell", () => {
  it("Git Bash's drive paths are the drive's", () => {
    const posix = root.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);
    expect(reads(`cat ${posix}/.env`).map((p) => p.toLowerCase())).toEqual([at(".env").toLowerCase()]);
    expect(isPlacedPath(reads("cat /etc/app/.env")[0])).toBe(false);
  });

  it("PowerShell has none", () => {
    shell.kind = "powershell";
    try {
      expect(reads("Get-Content .env")).toEqual([at(".env")]);
      expect(isPlacedPath(reads("cat /c/app/.env")[0])).toBe(false);
    } finally { shell.kind = "bash"; }
  });
});

describe("a name that is no file being read", () => {
  it.each([
    "ls -la .env", "test -f .env && echo yes", "git check-ignore .env", "git add .env", "echo A=1 > .env", "rm .env", "wc -l .env", "grep -l KEY .env",
    "grep -rn .env src", "rg '.env' src", "jq .key notes.txt", "jq -r .env notes.txt", "tar czf out.tgz --exclude=.env .", "rsync -a --exclude .env a b",
    `git commit -m "rotate server.key"`, "cat notes.txt", "cat *", "grep x *", "cat credentials", "cat .environment", "echo .env",
    "Test-Path .env", "Get-ChildItem .env", "Get-Item .env", "Remove-Item .env", "New-Item .env", "Set-Content .env x", "Add-Content -Path .env -Value x", "Out-File .env",
    "sed -i s/a/b/ .env", "tee .env", "sha256sum .env", "zip out.zip . -x .env", "code .env", "gh secret set -f .env", "git log -- .env", "git ls-tree HEAD .env",
    "git stash push .env", "cat > README.md <<'EOF'\ncat .env\nEOF",
  ])("%s", (command) => expect(reads(command)).toEqual([]));
});

it("a heredoc a shell runs is a command; `git log -p` and `diff` print the file", () => {
  for (const command of ["bash <<'EOF'\ncat .env\nEOF", "git log -p -- .env", "diff .env notes.txt"]) expect(reads(command), command).toEqual([at(".env")]);
});

it("a template is no credential file, and says it is a template", () => {
  for (const name of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.production.example"]) {
    expect(filesReadByCommand(`cat ${name}`, root), name).toEqual([{ path: at(name), kind: "template", prints: true, bare: true }]);
    expect(reads(`cat ${name}`), name).toEqual([]);
  }
});

it("says whether a command shows a file or uses it", () => {
  const read = (command: string) => filesReadByCommand(command, root).map((r) => [r.prints, r.bare]);
  expect(read("cat client.key")).toEqual([[true, true]]);
  expect(read("curl --key client.key https://x")).toEqual([[false, true]]);
  expect(read("curl --key ./client.key https://x; cat client.key")).toEqual([[true, false]]);
});

// The walk runs on the server's own thread, on every shell call.
it("a word of too many braces is judged by its pieces", () => {
  expect(reads("cat {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{x,.env}")).toEqual([at(".env")]);
});

it("reads a long command in linear time, and one no shell could take not at all", () => {
  const long = (piece: string, size = 200 * 1024) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
  for (const piece of ["(", "((", "$((", "cd a && ", "cat .env; ", "$(cat .env) ", "a/", "{a,b}", "cat {a,b} ", "`", "'", "x=1;"]) {
    for (const text of [long(piece), `echo ${long(piece)}`]) {
      const started = performance.now();
      sensitivePathsReadByCommand(text, root);
      expect(performance.now() - started, `${piece} ×${text.length}`).toBeLessThan(3000);
    }
  }
  // Longer than any shell takes: whatever credential file it names is read.
  expect(filesReadByCommand(`cat ./.env # ${"x".repeat(MAX_COMMAND_READ)}`, root)).toEqual([{ path: at(".env"), kind: "sensitive", prints: true, bare: false, unread: true }]);
  expect(reads(`cat notes.txt # ${"x".repeat(MAX_COMMAND_READ)}`)).toEqual([]);
}, 60_000);
