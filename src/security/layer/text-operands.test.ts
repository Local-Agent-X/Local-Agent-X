import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateShellPaths } from "./shell-path-guard.js";
import { textOperands } from "./text-operands.js";
import { readCEscapes } from "./shell-escape-decode.js";

const OUTSIDE = process.platform === "win32" ? "C:/Windows/System32/drivers/etc/hosts" : "/etc/hosts";

let root: string;
let workspace: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "lax-textop-")));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const allowed = (command: string) =>
  evaluateShellPaths(command, { workspace, fileAccessMode: "workspace", allowedPathCheck: () => false }).allowed;
const of = (command: string) => { const w = command.split(" "); return textOperands(w, 0, w[0]); };

describe("text a command reads is not checked as a file", () => {
  it("allows the commands that were refused for an escape or a pattern", () => {
    for (const command of [
      `tr -d '\\r' < sales/orders.csv`,
      `cat sales/orders.csv | tr -d '\\r' | awk -F, '{s+=$3} END {print s}'`,
      `tr '\\n' ' ' < a.txt`,
      `tr '/' '-' < a.txt > b.txt`,
      `sed -n '/^Q1/p' a.csv`,
      `sed -e '/x/d' -e '/y/d' a.csv`,
      `sed --expression='/x/d' a.csv`,
      `sed -E -n '/^Q[1-4]/p' a.csv`,
      `awk '/^2025/ {print}' a.csv`,
      `awk -F '\\t' '/^x/ {print $1}' a.tsv`,
      `awk -v OFS='\\t' '{print $1, $2}' a.csv`,
      `jq '..' a.json`,
      `jq -r --arg root '/srv' '.[$root]' a.json`,
      `cut -d '\\t' -f1 a.tsv`,
      `cut --delimiter='/' -f2 a.txt`,
      `sort -t '/' -k2 a.txt`,
      `paste -d '\\t' a.txt b.txt`,
      `printf '\\n'`,
      `printf '\\r\\n' >> a.txt`,
      `echo -e '\\tindented'`,
    ]) expect(allowed(command), command).toBe(true);
  });

  it("still checks every file the same commands name", () => {
    for (const command of [
      `tr -d '\\r' < ${OUTSIDE}`,
      `tr a b > ${OUTSIDE}`,
      `tr a b >${OUTSIDE}`,
      `sed -n '/x/p' ${OUTSIDE}`,
      `sed -e '/x/d' ${OUTSIDE}`,
      `sed -f ${OUTSIDE} a.csv`,
      `sed --file=${OUTSIDE} a.csv`,
      `awk '/x/' ${OUTSIDE}`,
      `awk -f ${OUTSIDE} a.csv`,
      `awk -i ${OUTSIDE} '{print}' a.csv`,
      `jq . ${OUTSIDE}`,
      `jq --rawfile x ${OUTSIDE} . a.json`,
      `jq -f ${OUTSIDE} a.json`,
      `cut -d , -f1 ${OUTSIDE}`,
      `sort -t , ${OUTSIDE}`,
      `sort -o ${OUTSIDE} a.txt`,
      `printf '%s' ${OUTSIDE}`,
      `printf ${OUTSIDE}`,
      `echo -e ${OUTSIDE}`,
      `echo ${OUTSIDE}`,
      `cat ${OUTSIDE}`,
    ]) expect(allowed(command), command).toBe(false);
  });

  it("gives a command that runs another no answer beyond grep's", () => {
    expect(allowed(`tr -d $(cat ${OUTSIDE})`)).toBe(false);
    expect(of("tr -d `x` y").notFiles.size).toBe(0);
    expect(of("grep `x` y").notFiles.has(1)).toBe(true);
  });
});

describe("textOperands", () => {
  it("names every operand of tr, less a redirect and its target", () => {
    expect([...of("tr -d a < in > out").notFiles]).toEqual([1, 2]);
  });
  it("names the script by its place, or by its flag", () => {
    expect([...of("sed -n /x/p a.csv").notFiles]).toEqual([2]);
    expect([...of("sed -e /x/d a.csv").notFiles]).toEqual([2]);
    expect([...of("sed -ne /x/p -e /y/p a.csv").notFiles]).toEqual([2, 4]);
    expect([...of("sed -l 80 /x/p a.csv").notFiles]).toEqual([2, 3]);
    expect([...of("awk -F : /x/ a.csv").notFiles]).toEqual([2, 3]);
    expect([...of("jq --arg k v .a a.json").notFiles]).toEqual([2, 3, 4]);
    expect([...of("sed -- /x/p a.csv").notFiles]).toEqual([2]);
  });
  it("stops at a flag it does not know: its value could be a file", () => {
    expect(of("sed -f s.sed a.csv").notFiles.size).toBe(0);
    expect(of("sed --follow-symlinks /x/p a.csv").notFiles.size).toBe(0);
    expect(of("awk -f p.awk a.csv").notFiles.size).toBe(0);
    expect(of("jq --slurpfile x f.json . a.json").notFiles.size).toBe(0);
    expect(of("sed -n >out /x/p").notFiles.size).toBe(0);
  });
  it("reads escapes only where the command does", () => {
    expect([...of("printf %s\\n a b").escaped]).toEqual([1]);
    expect([...of("printf -v out %s a").escaped]).toEqual([3]);
    expect([...of("echo -e a b").escaped]).toEqual([2, 3]);
    expect(of("echo a b").escaped.size).toBe(0);
    expect(of("cat a b").escaped.size).toBe(0);
    expect(readCEscapes("\\r\\n")).toBe("\r\n");
    expect(readCEscapes("\\Windows\\win.ini")).toBe("\\Windows\\win.ini");
  });
});
