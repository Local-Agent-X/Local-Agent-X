/**
 * A yes stands in for the approval card only when the agent's last message
 * holds the exact command about to run (owner's rule, 2026-12-26), as the thing
 * its closing question asks about. Naming the command, or its target, while
 * asking something else is not proposing the command.
 */
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { applyIrreversibleFloor } from "../approval-decision.js";
import { splitShellSegments, tokenizeCommand } from "../security/layer/shell-lex.js";
import { markHarnessRow } from "../harness-rows.js";
import { chatTurnOf, consentedInChat, type ChatTurn } from "./chat-consent.js";
import { currentHumanText } from "./unnamed-delete-gate.js";

const DELETE_FOO = "git branch -D agent/foo";

/** What the floor decides for `command` after the agent wrote `assistant`. */
function floor(command: string, assistant: string, user = "yes") {
  const rows: ChatCompletionMessageParam[] = [
    { role: "user", content: "clean up the repo" },
    { role: "assistant", content: assistant },
    { role: "user", content: user },
  ];
  return applyIrreversibleFloor("allow-with-rollback", "bash", { command }, chatTurnOf(rows));
}
const RUNS = "allow-with-rollback";

describe("a yes covers only the exact command the agent wrote", () => {
  it("asks when the agent mentioned the target and proposed something else", () => {
    expect(floor(DELETE_FOO, "The work is on branch `agent/foo`. Shall I run the tests?")).toBe("ask");
    expect(floor(DELETE_FOO, "Want me to delete `agent/foo`?")).toBe("ask");
  });

  it("asks when only the user's message, or an older agent message, holds the command", () => {
    expect(floor(DELETE_FOO, "What next for `agent/foo`?", `yes, ${DELETE_FOO}`)).toBe("ask");
    const rows: ChatCompletionMessageParam[] = [
      { role: "assistant", content: `Shall I run \`${DELETE_FOO}\`?` },
      { role: "user", content: "later" },
      { role: "assistant", content: "OK, leaving agent/foo. Shall I run the tests?" },
      { role: "user", content: "yes" },
    ];
    expect(consentedInChat(DELETE_FOO, chatTurnOf(rows))).toBe(false);
  });

  it("runs the command the agent's closing question holds as code", () => {
    expect(floor(DELETE_FOO, `Shall I run \`${DELETE_FOO}\`?`)).toBe(RUNS);
    expect(floor(DELETE_FOO, `\`agent/foo\` is merged. **Shall I run \`${DELETE_FOO}\`?**\n`)).toBe(RUNS);
    expect(floor(DELETE_FOO, `\`git fetch\` found nothing new.\n\nShall I run \`${DELETE_FOO}\`?`)).toBe(RUNS);
  });

  it("asks when the command stands anywhere but in the closing question", () => {
    for (const said of [
      `I will not run \`${DELETE_FOO}\`. Shall I run the tests?`,
      `Shall I run \`${DELETE_FOO}\`? Or the tests first?`,
      `I would run:\n\n\`\`\`bash\n${DELETE_FOO}\n\`\`\`\n\nOK?`,
      `I never run \`${DELETE_FOO}\`.`,
    ]) expect(floor(DELETE_FOO, said), said).toBe("ask");
  });

  it("asks when the command is not marked as code, where nothing says where it begins", () => {
    expect(floor(DELETE_FOO, `Shall I run ${DELETE_FOO}?`)).toBe("ask");
    expect(floor("rm -rf build", "Clear build? Shall I run ssh box rm -rf build?")).toBe("ask");
  });

  it("asks for either of two commands in one question", () => {
    const two = "Shall I run `git branch -D agent/foo` or `rm -rf build`?";
    expect(floor(DELETE_FOO, two)).toBe("ask");
    expect(floor("rm -rf build", two)).toBe("ask");
  });

  it("never runs a second command the question holds in plain words", () => {
    const after = `Shall I run \`${DELETE_FOO}\` and then rm -rf build?`;
    expect(floor("rm -rf build", after)).toBe("ask");
    expect(floor(DELETE_FOO, after)).toBe("ask");
    const before = `Shall I run rm -rf build and then \`${DELETE_FOO}\`?`;
    expect(floor("rm -rf build", before)).toBe("ask");
    expect(floor(DELETE_FOO, before)).toBe(RUNS);
  });

  it("asks for a chain even when the agent asked with that exact chain", () => {
    expect(floor(`${DELETE_FOO} && rm -rf build`, `Shall I run \`${DELETE_FOO} && rm -rf build\`?`)).toBe("ask");
  });

  it("asks when a longer command holds the call, or the call only starts like it", () => {
    expect(floor("git push --force origin main", "Shall I run `git push --force origin main && rm -rf dist`?")).toBe("ask");
    expect(floor("git push --force", "Shall I run `git push --force origin main && rm -rf dist`?")).toBe("ask");
    expect(floor("rm -rf dist", "dist is stale. Shall I run `rm -rf dist-old`?")).toBe("ask");
    expect(floor("rm -rf dist-old", "dist-old is stale. Shall I run `rm -rf dist`?")).toBe("ask");
  });

  it("keeps whitespace that can be part of a name", () => {
    expect(floor('rm -rf "a  b"', 'a  b is stale. Shall I run `rm -rf "a b"`?')).toBe("ask");
    expect(floor('rm -rf "a b"', 'Shall I run `rm -rf "a b"`?')).toBe(RUNS);
    expect(floor("rm -rf a\u00a0b", "a\u00a0b is stale. Shall I run `rm -rf a b`?")).toBe("ask");
    expect(floor("rm -rf build", "Shall I run `rm -rf 'build'`?")).toBe("ask");
  });

  it("folds whitespace on either side, and nothing else", () => {
    expect(floor(DELETE_FOO, "Shall I run `git  branch   -D\tagent/foo`?")).toBe(RUNS);
    expect(floor(DELETE_FOO, "Shall I run `git branch\n-D agent/foo`?")).toBe("ask");
    expect(floor("  git branch  -D agent/foo ", `Shall I run \`${DELETE_FOO}\`?`)).toBe(RUNS);
    expect(floor(DELETE_FOO, "Shall I run `git branch -d agent/foo`?")).toBe("ask");
    expect(floor(DELETE_FOO, "Shall I run `git branch -D Agent/foo`?")).toBe("ask");
  });

  it("asks when the call is not the command that was proposed", () => {
    const proposed = `Shall I run \`${DELETE_FOO}\`? It leaves agent/bar and agent/foo2 alone.`;
    for (const call of ["git branch -D agent/foo2", `${DELETE_FOO} --force`, `${DELETE_FOO} agent/bar`, "git branch -D --force agent/foo"]) {
      expect(floor(call, proposed), call).toBe("ask");
    }
  });

  it("asks when the proposed command only starts or ends with the call", () => {
    expect(floor("git push --force origin", "Shall I run `git push --force origin main --dry-run`?")).toBe("ask");
    expect(floor("rm -rf build", "Clear build? Shall I run `rm -rf build/cache`?")).toBe("ask");
    expect(floor("rm -rf build", "Clear build? Shall I run `rm -rf build*`?")).toBe("ask");
    expect(floor("rm -rf build", "Clear build? I would run:\n```\nssh box rm -rf build\n```")).toBe("ask");
  });
});

describe("what else in the closing question means a yes does not say which", () => {
  const T = "`";
  it.each([
    ["a one-word command", `Should I run ${T}./archive.sh${T} or ${T}${DELETE_FOO}${T}?`],
    ["a code tag", `Shall I run <code>git branch -m agent/foo old/foo</code> or ${T}${DELETE_FOO}${T}?`],
    ["a tilde fence", `Which one?\n~~~\ngit branch -m agent/foo old/foo\n~~~\nor ${T}${DELETE_FOO}${T}?`],
    ["unbalanced backticks", `Shall I run ${T}${T}${T}git branch -m agent/foo x${T}${T} or ${T}${DELETE_FOO}${T}?`],
    ["the command inside a link's address", `Shall I [run the tests](x ${T}${DELETE_FOO}${T}?)`],
  ])("%s", (_name, said) => {
    expect(floor(DELETE_FOO, said)).toBe("ask");
  });

  it("but the command's own target in code is no alternative", () => {
    expect(floor(DELETE_FOO, `Delete ${T}agent/foo${T} with ${T}${DELETE_FOO}${T}?`)).toBe(RUNS);
    expect(floor(DELETE_FOO, `Delete ${T}agent/bar${T} with ${T}${DELETE_FOO}${T}?`)).toBe("ask");
  });

  // Known, and left: telling these apart takes reading the prose.
  it("passes a question that holds the command without asking to run it, and an alternative in plain words", () => {
    expect(floor(DELETE_FOO, `Did you already run ${T}${DELETE_FOO}${T}?`)).toBe(RUNS);
    expect(floor(DELETE_FOO, `Should I keep the branch, or run ${T}${DELETE_FOO}${T}?`)).toBe(RUNS);
  });
});

describe("a command the page shows less of than would run", () => {
  it.each([
    ["words on a fence's label line", "rm -rf important build", "Shall I run\n```rm -rf important\nbuild\n```\n?"],
    ["one word on a fence's label line", "rm -rf build", "Clear build?\n```rm\n-rf build\n```\n?"],
    ["a fence of two lines", "git clean -fd build", "Shall I run\n```\ngit clean -fd\nbuild\n```\n?"],
    ["a link", 'rm -rf "build[/cache](/x/important)"', 'Shall I run `rm -rf "build[/cache](/x/important)"`?'],
    ["maths", String.raw`find . \( -name tmp %/important \) -delete`, "Shall I run `" + String.raw`find . \( -name tmp %/important \) -delete` + "`?"],
    ["a picture's address", "git push --force https://h.co/a.png", "Shall I run `git push --force https://h.co/a.png`?"],
    ["a workspace file's folder", "rm -rf workspace/keep/a.pdf", "Shall I run `rm -rf workspace/keep/a.pdf`?"],
    ["a character that draws nothing", "rm -rf build\u200b", "Shall I run `rm -rf build\u200b`?"],
    ["a character that reorders the rest", "rm -rf \u202edliub", "Shall I run `rm -rf \u202edliub`?"],
    ["a carriage return the shell keeps in the name", "rm -rf build\rcache", "Clear build\rcache? Shall I run `rm -rf build cache`?"],
  ])("%s", (_name, command, said) => {
    expect(floor(command, said)).toBe("ask");
  });

  it("a fence or a longer run of backticks, which the page may pair differently", () => {
    expect(floor(DELETE_FOO, `Shall I run\n\n\`\`\`\n${DELETE_FOO}\n\`\`\`\n?`)).toBe("ask");
    expect(floor(DELETE_FOO, `Shall I run \`\` ${DELETE_FOO} \`\`?`)).toBe("ask");
  });
});

describe("the target must stand in the chat as a whole word", () => {
  it("asks when quotes in the command split the name, and prose only holds it inside another", () => {
    expect(floor('rm -rf "di"st', 'The distribution is stale. Shall I run `rm -rf "di"st`?')).toBe("ask");
    expect(floor('rm -rf "di"st', 'The dist folder is stale. Shall I run `rm -rf "di"st`?')).toBe(RUNS);
  });
});

it("reads a long run of spaces in linear time", () => {
  const spaces = " ".repeat(400_000);
  const started = performance.now();
  expect(floor(DELETE_FOO, `Shall I run \`git${spaces}x\`?`)).toBe("ask");
  expect(floor(DELETE_FOO, `Shall I run \`"git"${spaces}x\`?`)).toBe("ask");
  expect(performance.now() - started).toBeLessThan(2_000);
});

const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });
const result: ChatCompletionMessageParam = { role: "tool", tool_call_id: "c", content: "ok" };
const calls = (content: string, name: string, args: unknown): ChatCompletionMessageParam =>
  ({ role: "assistant", content, tool_calls: [{ id: "c", type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] });
const PROPOSED = `Shall I run \`${DELETE_FOO}\`?`;
const floorOf = (rows: ChatCompletionMessageParam[]) => applyIrreversibleFloor("allow-with-rollback", "bash", { command: DELETE_FOO }, chatTurnOf(rows));

describe("the yes answers the question its turn ended on", () => {
  it("never one asked before the user's previous message", () => {
    const rows = [
      user("clean up"), agent(PROPOSED), user("show me its log"),
      calls("", "bash", { command: "git log agent/foo" }), result,
      calls("", "wrap_up", { recap: "It holds unmerged work, so I am leaving it.", ask: "Want me to run the test suite now?" }), result,
      user("yes"),
    ];
    expect(chatTurnOf(rows)).toEqual({ user: "yes", assistant: "Want me to run the test suite now?", onCard: true });
    expect(floorOf(rows)).toBe("ask");
    expect(chatTurnOf([agent(PROPOSED), user("hm"), user("yes")])).toEqual({ user: "yes" });
    expect(chatTurnOf([agent(PROPOSED), { role: "user", content: [{ type: "text", text: "no" }] }, user("yes")])).toEqual({ user: "yes" });
  });

  it("the tool's question, not the prose beside it", () => {
    expect(floorOf([user("go"), calls(PROPOSED, "wrap_up", { recap: "r", ask: "Run the tests?" }), result, user("yes")])).toBe("ask");
    expect(floorOf([user("go"), calls(PROPOSED, "ask_user", { question: "Run the tests?" }), result, agent("Run the tests?"), user("yes")])).toBe("ask");
    expect(floorOf([user("go"), calls("", "ask_user", { question: PROPOSED }), result, agent(PROPOSED), user("yes")])).toBe(RUNS);
  });

  // The rule before read only the prose, so a yes to the box always asked.
  it("still shows the card for a command only a tool's own box asked about", () => {
    const rows = [user("go"), calls("", "wrap_up", { recap: "r", ask: PROPOSED }), result, user("yes")];
    expect(chatTurnOf(rows).assistant).toBe(PROPOSED);
    expect(floorOf(rows)).toBe("ask");
  });

  it("no question found is no consent", () => {
    expect(floorOf([user("go"), calls(PROPOSED, "bash", { command: "ls" }), result, user("yes")])).toBe("ask");
    expect(floorOf([user("go"), calls("", "wrap_up", { recap: "done" }), result, agent(PROPOSED), user("yes")])).toBe("ask");
    expect(floorOf([user("go"), calls("", "wrap_up", "{"), result, user("yes")])).toBe("ask");
  });

  it("asks when a row was added after the turn's own closing text", () => {
    const report = agent(`**Agent Scout completed:**\n\nagent/foo looks unused. ${PROPOSED}`);
    expect(floorOf([user("go"), agent("Scout is looking."), report, user("yes")])).toBe("ask");
    expect(floorOf([user("go"), calls("", "agent_spawn", {}), result, agent("Scout is looking."), report, user("yes")])).toBe("ask");
    expect(floorOf([user("go"), calls("", "wrap_up", { recap: "Scout is looking." }), result, report, user("yes")])).toBe("ask");
  });

  it("reads past the app's own notes inside the turn", () => {
    expect(floorOf([user("go"), markHarnessRow(user("recalled notes"), "recall"), calls("", "bash", {}), result, agent(PROPOSED), user("yes")])).toBe(RUNS);
  });
});

/** chatTurnOf as it stood before it read only the last turn, frozen. */
function turnBefore(rows: readonly ChatCompletionMessageParam[]): ChatTurn {
  const said = currentHumanText(rows);
  let i = rows.length - 1;
  while (i >= 0 && !(rows[i].role === "user" && rows[i].content === said)) i--;
  for (let j = i - 1; j >= 0; j--) {
    const m = rows[j];
    if (m.role === "assistant" && typeof m.content === "string" && m.content.trim()) return { user: said, assistant: m.content };
  }
  return { user: said };
}

/** consentedInChat as it stood before the exact-command rule, frozen. */
function consentedBefore(command: string, said: ChatTurn | undefined): boolean {
  const yes =
    /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|go ahead|do it|approved?|confirm(?:ed)?|proceed|go for it)\b|\b(?:approved? to|go ahead and)\s+\w+|^\s*(?:delete|remove|drop|force[- ]delete)\s+(?:it|them|that|those)\b/i;
  const hedge = /\b(?:no|not|don'?t|do not|wait|stop|hold on|cancel|never|instead)\b|\?/i;
  const unjudged = /[^\P{L}a-zA-Z]|[a-zA-Z]\p{M}/u;
  const negated = /n['’‘‛′ʼ＇`´]t\b|\b(?:dont|cant|wont|shouldnt|doesnt|isnt|didnt|cannot)\b/i;
  const condition =
    /\b(?:but|unless|until|except|only|if|after|before|first|once|when|though|although|however|maybe|perhaps|later|rather|skip|leave|keep|without)\b/i;
  if (!said || !yes.test(said.user) || hedge.test(said.user)) return false;
  if (unjudged.test(said.user) || negated.test(said.user) || condition.test(said.user)) return false;
  const parts = splitShellSegments(command).map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 1) return false;
  const words = tokenizeCommand(parts[0]).filter((w) => !/^\w+=/.test(w));
  const program = (words.shift() ?? "").toLowerCase();
  const sub = program === "git" ? words.findIndex((w) => !w.startsWith("-")) : -1;
  if (sub >= 0) words.splice(sub, 1);
  const targets = words.filter((w) => !w.startsWith("-"));
  const named = `${said.assistant ?? ""}\n${said.user}`;
  return targets.length > 0 && targets.every((t) => {
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\w./~-])${escaped}(?:$|[^\\w./~-])`, "i").test(named);
  });
}

describe("against the rule before it", () => {
  it("never skips a card that was shown before, over generated conversations", () => {
    let seed = 20261228;
    const pick = <T>(from: readonly T[]): T => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return from[Math.floor((seed / 2 ** 32) * from.length)];
    };
    const TEXTS = ["", PROPOSED, "Run the tests?", `agent/foo is stale. ${PROPOSED}`, "agent/foo is stale."];
    const row = (): ChatCompletionMessageParam => {
      const text = pick(TEXTS);
      return pick([
        () => user(pick(["yes", "go ahead", "show me the log"])), () => agent(text), () => agent(text), () => result,
        () => calls(text, "bash", { command: "ls" }), () => calls(text, "ask_user", { question: pick(TEXTS) }),
        () => calls(text, "wrap_up", { recap: "r", ask: pick(TEXTS) }), () => markHarnessRow(user(text), "nudge"),
      ])();
    };
    let now = 0;
    let before = 0;
    for (let i = 0; i < 40_000; i++) {
      const rows = [...Array.from({ length: pick([1, 2, 3, 4, 6]) }, row), user("yes")];
      const was = consentedBefore(DELETE_FOO, turnBefore(rows));
      const is = consentedInChat(DELETE_FOO, chatTurnOf(rows));
      if (is && !was) throw new Error(`now runs without a card: ${JSON.stringify(rows)}`);
      now += Number(is);
      before += Number(was);
    }
    expect(now).toBeGreaterThan(1000);
    expect(before).toBeGreaterThan(now);
  });

  it("never skips a card that was shown before, over generated messages and commands", () => {
    let seed = 20261226;
    const below = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const pick = <T>(from: readonly T[]): T => from[below(from.length)];
    const PROGRAMS = ["git branch -D", "git push --force", "rm -rf", "rm -r -f", "git clean -fd", "git reset --hard", "FOO=1 rm -rf"];
    const TARGETS = ["agent/foo", "agent/foo2", "Agent/Foo", "build", "build/cache", ".", "..", "\"a  b\"", "'a b'", "--force", "a;b", "$(x)", "*", "C:\\x\\build"];
    const GAPS = [" ", " ", " ", "  ", "\t", "\n", " && ", " \\\n"];
    const USERS = ["yes", "Yes, do it", "go ahead", "approved to remove it", "yes but wait", "no", "yes?", "thanks", "", "delete it", "yes agent/foo build"];
    const WRAPS: Array<(c: string) => string> = [
      (c) => `Run \`${c}\`?`, (c) => `Run ${c}?`, (c) => `\`\`\`bash\n${c}\n\`\`\`\nOK?`, (c) => `Run \`\`${c}\`\`.`,
      (c) => `Run "${c}", then test.`, (c) => c, (c) => `\`${c}`, (c) => `Run \`${c} --dry-run\`?`, () => "Shall I run the tests?",
    ];
    const command = () => {
      let c = pick(PROGRAMS);
      for (let n = below(4); n > 0; n--) c += pick(GAPS) + pick(TARGETS);
      return c;
    };
    let now = 0;
    let before = 0;
    for (let i = 0; i < 40_000; i++) {
      const call = command();
      const written = pick([call, call.replace(/\s+/g, " "), command()]);
      const assistant = pick([undefined, `${pick(TARGETS)} ${pick(WRAPS)(written)}`, pick(WRAPS)(written)]);
      const said = pick([undefined, ...Array<ChatTurn>(9).fill({ user: pick(USERS), assistant })]);
      const was = consentedBefore(call, said);
      const is = consentedInChat(call, said);
      if (is && !was) throw new Error(`now runs without a card: ${JSON.stringify({ call, said })}`);
      now += Number(is);
      before += Number(was);
    }
    expect(now).toBeGreaterThan(100);
    expect(before).toBeGreaterThan(now);
  });
});
