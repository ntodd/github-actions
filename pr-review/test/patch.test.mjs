// patch.mjs over a real git repository: the apply job's clean checkout of
// the head, and patches the way the fix job writes them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchChanges, refusal } from "../lib/patch.mjs";

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

// A repository at its head, and a patch made by editing a copy of it.
function fixture(edit) {
  const root = mkdtempSync(join(tmpdir(), "pr-review-patch-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "lib"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "lib/a.ex"), "one\ntwo\n");
  writeFileSync(join(repo, "lib/old.ex"), "old\n");
  writeFileSync(join(repo, "run.sh"), "#!/bin/sh\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "head");
  const copy = join(root, "copy");
  git(root, "clone", "-q", repo, copy);
  edit(copy);
  git(copy, "add", "-A");
  const patchFile = join(root, "fix.patch");
  writeFileSync(patchFile, git(copy, "diff", "--cached", "--binary", "--no-renames", "HEAD"));
  return { root, repo, patchFile };
}

test("a patch becomes the list of files it changes, with their new contents and modes, and the checkout is left clean", () => {
  const f = fixture((dir) => {
    writeFileSync(join(dir, "lib/a.ex"), "one\nTWO\n");
    writeFileSync(join(dir, "lib/new.ex"), "new\n");
    rmSync(join(dir, "lib/old.ex"));
    chmodSync(join(dir, "run.sh"), 0o755);
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 255, 1, 254]));
  });
  const changes = patchChanges({ cwd: f.repo, patchFile: f.patchFile });
  assert.deepEqual(
    changes.map((c) => [c.path, c.status, c.mode, c.content?.toString("latin1") ?? null]),
    [
      ["bin.dat", "A", "100644", "\u0000\u00ff\u0001\u00fe"],
      ["lib/a.ex", "M", "100644", "one\nTWO\n"],
      ["lib/new.ex", "A", "100644", "new\n"],
      ["lib/old.ex", "D", null, null],
      ["run.sh", "M", "100755", "#!/bin/sh\n"],
    ],
  );
  assert.equal(git(f.repo, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(f.repo, "lib/a.ex"), "utf8"), "one\ntwo\n");
});

test("a patch that doesn't apply to the head is an error that says so", () => {
  const f = fixture((dir) => writeFileSync(join(dir, "lib/a.ex"), "one\nTWO\n"));
  writeFileSync(join(f.repo, "lib/a.ex"), "something else\n");
  git(f.repo, "commit", "-qam", "moved");
  assert.throws(() => patchChanges({ cwd: f.repo, patchFile: f.patchFile }), /doesn't apply to the head/);
  assert.equal(git(f.repo, "status", "--porcelain"), "");
});

test("a patch can't write outside the checkout", () => {
  const f = fixture(() => {});
  writeFileSync(f.patchFile, "diff --git a/../escape.txt b/../escape.txt\nnew file mode 100644\n--- /dev/null\n+++ b/../escape.txt\n@@ -0,0 +1 @@\n+out\n");
  assert.throws(() => patchChanges({ cwd: f.repo, patchFile: f.patchFile }), /doesn't apply/);
  assert.equal(existsSync(join(f.root, "escape.txt")), false);
});

const change = (path, over = {}) => ({ path, status: "M", mode: "100644", content: Buffer.from("x"), ...over });

test("a patch is refused whole when it touches .github, the agent config, or adds a link", () => {
  assert.equal(refusal([change("lib/a.ex"), change("docs/b.md", { status: "D", mode: null, content: null })]), null);
  assert.match(refusal([]), /no changes/);
  for (const path of [".github/workflows/ci.yml", ".GitHub/CODEOWNERS", "CLAUDE.md", "sub/AGENTS.md", ".claude/settings.json", "apps/web/.claude/hooks/x.sh", ".mcp.json", "REVIEW.md"]) {
    assert.match(refusal([change("lib/a.ex"), change(path)]), new RegExp(`\`${path.replace(/[.]/g, "\\.")}\``), path);
    assert.match(refusal([change(path, { status: "D", mode: null, content: null })]), /can't be changed/, path);
  }
  assert.match(refusal([change("lib/link", { status: "A", mode: "120000" })]), /symbolic link/);
  assert.match(refusal([change("vendor/mod", { status: "A", mode: "160000" })]), /submodule/);
});

test("a symlink in a patch is reported with its mode, so it can be refused", () => {
  const f = fixture((dir) => symlinkSync("/etc/passwd", join(dir, "lib/link")));
  const changes = patchChanges({ cwd: f.repo, patchFile: f.patchFile });
  assert.deepEqual(changes.map((c) => [c.path, c.mode]), [["lib/link", "120000"]]);
  assert.match(refusal(changes), /symbolic link/);
});
