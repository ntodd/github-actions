import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure } from "../lib/configure.mjs";

function config() {
  const dir = mkdtempSync(join(tmpdir(), "pr-review-config-"));
  writeFileSync(join(dir, "CLAUDE.md"), "my rules\n");
  for (const skill of ["code-review", "humanizer", "issue-fix-stack"]) {
    mkdirSync(join(dir, "skills", skill), { recursive: true });
    writeFileSync(join(dir, "skills", skill, "SKILL.md"), `${skill}\n`);
  }
  mkdirSync(join(dir, "hooks"));
  writeFileSync(join(dir, "hooks", "x.sh"), "echo hi\n");
  return dir;
}

test("copies CLAUDE.md and only the skills asked for, never the hooks", () => {
  const home = mkdtempSync(join(tmpdir(), "pr-review-home-"));
  const out = configure({ home, configDir: config(), skills: ["code-review", "humanizer", "missing"] });

  assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), "my rules\n");
  assert.ok(existsSync(join(home, ".claude", "skills", "code-review", "SKILL.md")));
  assert.ok(existsSync(join(home, ".claude", "skills", "humanizer", "SKILL.md")));
  assert.equal(existsSync(join(home, ".claude", "skills", "issue-fix-stack")), false);
  assert.equal(existsSync(join(home, ".claude", "hooks")), false);
  assert.deepEqual(out.skills, ["code-review", "humanizer"]);
  assert.equal(out.claudeMd, true);
});

test("writes settings for an unattended, quiet run with hooks off", () => {
  const home = mkdtempSync(join(tmpdir(), "pr-review-home-"));
  configure({ home, configDir: config(), skills: [] });
  const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  assert.equal(settings.disableAllHooks, true);
  assert.equal(settings.includeCoAuthoredBy, false);
  assert.equal(settings.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
});

test("works with no config directory at all", () => {
  const home = mkdtempSync(join(tmpdir(), "pr-review-home-"));
  const out = configure({ home, configDir: join(home, "nope"), skills: ["code-review"] });
  assert.equal(out.claudeMd, false);
  assert.deepEqual(out.skills, []);
  assert.ok(existsSync(join(home, ".claude", "settings.json")));
});
