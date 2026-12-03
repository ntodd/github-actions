// Sets up ~/.claude on the VM from the owner's config repo: their
// CLAUDE.md and the skills the review uses. Not their hooks or settings,
// which a read-only review has no use for.

import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function configure({ home, configDir, skills }) {
  const claude = join(home, ".claude");
  mkdirSync(claude, { recursive: true });

  const claudeMd = existsSync(join(configDir, "CLAUDE.md"));
  if (claudeMd) cpSync(join(configDir, "CLAUDE.md"), join(claude, "CLAUDE.md"));

  const copied = [];
  for (const name of skills) {
    const from = join(configDir, "skills", name);
    if (!existsSync(join(from, "SKILL.md"))) continue;
    cpSync(from, join(claude, "skills", name), { recursive: true });
    copied.push(name);
  }

  const settings = {
    disableAllHooks: true,
    includeCoAuthoredBy: false,
    env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" },
  };
  writeFileSync(join(claude, "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  return { claudeMd, skills: copied };
}
