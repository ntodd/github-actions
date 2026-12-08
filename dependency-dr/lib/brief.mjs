// Writes the prompt for one update from prompts/review.md: the packages,
// where each one is unpacked, and what the registry's records show.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { githubRepo } from "./changelog.mjs";
import { fill } from "./prompt.mjs";

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts", "review.md");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function published(to) {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(to.publishedAt ?? "")?.[0];
  const how = [to.trusted && " from CI with a trusted publisher", to.provenance && ", with a provenance attestation"].filter(Boolean).join("");
  return `Published ${day ?? "on an unknown date"}${to.publisher ? ` by \`${to.publisher}\`` : ""}${how}.`;
}

function packageLine(unit, pkg) {
  const s = pkg.stats;
  const hard = [s.binary && `${s.binary} binary`, s.minified && `${s.minified} minified`].filter(Boolean).join(", ");
  const shape = pkg.from
    ? `\`${unit.name}\` ${pkg.from.version} → ${pkg.to.version} in \`${pkg.dir}/\`: ${s.changed} changed, ${s.added} added, ${s.removed} deleted${hard ? ` (${hard})` : ""}, a ${Math.max(1, Math.round(pkg.diffBytes / 1024))} KB diff.`
    : `\`${unit.name}\` ${pkg.to.version}, new to the lockfile, in \`${pkg.dir}/\`: ${plural(s.added, "file")}${hard ? ` (${hard})` : ""}.`;
  // Only a GitHub repository, rebuilt from its owner and name: the URL
  // is whatever the package's author typed.
  const repo = githubRepo(unit.sourceUrl);
  return `- ${shape} ${published(unit.to)}${repo ? ` Source: github.com/${repo}.` : ""}`;
}

export function brief({ update, prepared, repo, repoDir }) {
  const units = new Map(update.units.map((u) => [`${u.name}@${u.to.version}`, u]));
  const signals = [...update.signals, ...prepared.signals];
  return fill(readFileSync(TEMPLATE, "utf8"), {
    name: update.name,
    from: update.from,
    to: update.to,
    ecosystem: update.ecosystem,
    repo,
    count: plural(prepared.packages.length, "package"),
    packages: prepared.packages.map((p) => packageLine(units.get(`${p.name}@${p.to.version}`), p)).join("\n"),
    signals: signals.length ? signals.map((s) => `- ${s.level}: ${s.text}`).join("\n") : "Nothing stands out.",
    repo_dir: repoDir,
    project_dir: update.directory === "." ? repoDir : join(repoDir, update.directory),
    requirement: Boolean(update.requirement),
    requirement_file: update.requirement?.file ?? "",
    requirement_from: update.requirement?.from ?? "",
    requirement_to: update.requirement?.to ?? "",
  });
}
