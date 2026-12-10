// Gets the fix job's checkout ready for a Claude that can edit it, and
// turns what Claude did into patches. Claude has no shell and no git
// data. The repository's .git is moved out of its reach before it runs,
// and the patch is the difference from the tree it started on, so the
// agent config deleted for the run isn't part of it.

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { numberLines } from "./diff.mjs";
import { DIFF, git, rules, sanitize } from "./prepare.mjs";
import { fill } from "./prompt.mjs";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");

// One Claude run each: every fix together, since they share a commit, a
// run per draft, since each is a branch of its own from the same head,
// and the plans together. File it needs no run.
export function tasks(requests) {
  const of = (action) => requests.filter((r) => r.action === action);
  return [
    of("fix").length && { name: "fix", edit: true, draft: false, requests: of("fix") },
    ...of("draft").map((r) => ({ name: `draft-${r.findingId}`, edit: true, draft: true, requests: [r] })),
    of("plan").length && { name: "plan", edit: false, draft: false, requests: of("plan") },
  ].filter(Boolean);
}

// Quoted text can't close the block it's in, or open one that counts.
const TAGS = /<\/?(?:finding|finding-text|instructions|other-replies)\b[^>]*>/gi;
const quoted = (s) => String(s ?? "").replace(TAGS, "").trim();
const said = (list) => (list.length ? list.map((r) => `- ${quoted(r.author)}: ${quoted(r.body)}`).join("\n") : "None.");

const findingBlock = (r) =>
  [
    `<finding key="${r.key}">`,
    `Where: \`${quoted(r.path)}${r.line == null ? "" : `:${r.line}`}\``,
    "",
    "<finding-text>",
    quoted(r.finding),
    "</finding-text>",
    "",
    "<instructions>",
    said(r.instructions),
    "</instructions>",
    "",
    "<other-replies>",
    said(r.others),
    "</other-replies>",
    "</finding>",
  ].join("\n");

// Claude's answer, one result per request. Saying a fix was made doesn't
// make it so: with nothing changed, nothing was fixed.
export function taskResults(task, output, changed) {
  const given = new Map((Array.isArray(output?.results) ? output.results : []).filter((r) => r && typeof r === "object").map((r) => [r.key, r]));
  return task.requests.map((r) => {
    const g = given.get(r.key);
    if (!g || !["done", "failed"].includes(g.status)) return { key: r.key, status: "failed", note: "Claude gave no answer for this finding." };
    if (g.status === "done" && task.edit && !changed) return { key: r.key, status: "failed", note: "No change was made." };
    return { key: r.key, status: g.status, note: String(g.note ?? "").trim() };
  });
}

export function prepareFix({ cwd, context, configDir, configName, outDir, gitDir }) {
  const { pr } = context;
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  if (head !== pr.headSha) throw new Error(`the checkout is at ${head}, not the head the fixes were asked on, ${pr.headSha}`);
  const tip = (branch) => git(cwd, ["show-ref", "--verify", "--hash", `refs/remotes/origin/${branch}`], { allowFail: true })?.trim();
  const mergeBase = git(cwd, ["merge-base", tip(pr.baseRef) ?? pr.baseSha, head]).trim();
  const layers = rules({ cwd, pr, configDir, configName });

  const inputDir = join(outDir, "input");
  mkdirSync(inputDir, { recursive: true });
  writeFileSync(join(inputDir, "pr.diff"), numberLines(git(cwd, [...DIFF, mergeBase, head])));

  sanitize({ cwd });
  // Out of the checkout, and out of anywhere Claude can read or write.
  mkdirSync(dirname(gitDir), { recursive: true });
  try {
    renameSync(join(cwd, ".git"), gitDir);
  } catch {
    cpSync(join(cwd, ".git"), gitDir, { recursive: true });
    rmSync(join(cwd, ".git"), { recursive: true, force: true });
  }
  const g = (...args) => {
    const r = spawnSync("git", ["--git-dir", gitDir, "--work-tree", cwd, "-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`);
    return r.stdout;
  };
  // What Claude starts on: the head, less the agent config.
  g("add", "-A");
  const baseline = g("write-tree").trim();

  const systemFile = (edit) => {
    const file = join(outDir, edit ? "fix-system.md" : "plan-system.md");
    writeFileSync(file, [fill(readFileSync(join(PROMPTS, "fix-system.md"), "utf8"), { edit }), ...layers].join("\n\n") + "\n");
    return file;
  };

  return {
    head,
    inputDir,
    systemFile,
    prompt: (task) =>
      fill(readFileSync(join(PROMPTS, "fix.md"), "utf8"), {
        edit: task.edit,
        draft: task.draft,
        number: pr.number,
        author: pr.author,
        base_ref: pr.baseRef,
        head,
        input: inputDir,
        findings: task.requests.map(findingBlock).join("\n\n"),
      }),
    // Everything Claude changed since the baseline, as a patch that
    // applies to the head. Empty when nothing changed.
    patch() {
      g("add", "-A");
      return g("diff", "--cached", "--binary", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", baseline);
    },
    // Back to the baseline, for the next run.
    restore() {
      g("read-tree", "--reset", "-u", baseline);
      // Twice forced, so a repository Claude made inside the checkout goes too.
      g("clean", "-ffdxq");
    },
  };
}
