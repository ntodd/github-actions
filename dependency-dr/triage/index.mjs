// The triage job: checks what the resolve job wrote against the checkout
// and the registry, matches it against dependency-dr's pull requests and
// issues, and writes plan.json for the review and publish jobs.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env, main, number, setOutput, summary } from "../lib/action.mjs";
import { client } from "../lib/github.mjs";
import { hexClient, http, npmClient } from "../lib/registry.mjs";
import { runTriage } from "../lib/triage.mjs";
import { mixManifests } from "../lib/unused.mjs";

main(async () => {
  const ecosystem = env("DEPENDENCY_DR_ECOSYSTEM");
  const directory = env("DEPENDENCY_DR_DIRECTORY", ".").replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  const root = resolve(env("GITHUB_WORKSPACE", process.cwd()), directory);
  const repo = env("GITHUB_REPOSITORY");
  const label = env("DEPENDENCY_DR_FLAG_LABEL", "dependency-dr");
  const resolved = JSON.parse(readFileSync(join(env("DEPENDENCY_DR_RESOLVED"), "resolve.json"), "utf8"));
  const gh = client({ token: env("GITHUB_TOKEN"), repo, apiUrl: env("GITHUB_API_URL", "https://api.github.com") });
  const web = http();

  const { updates } = await runTriage({
    ecosystem,
    directory,
    repo,
    readBase: (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined),
    manifests: ecosystem === "mix" ? mixManifests(root) : "",
    resolved,
    hex: hexClient({ http: web }),
    npm: npmClient({ http: web }),
    gh: { ...gh, issues: () => gh.issues(label) },
    minAgeDays: number("DEPENDENCY_DR_MIN_AGE_DAYS", 3),
    maxOpenPrs: number("DEPENDENCY_DR_MAX_OPEN_PRS", 5),
  });

  const review = updates.filter((u) => u.action === "review");
  const refresh = updates.filter((u) => u.action === "refresh");
  if (review.length && env("DEPENDENCY_DR_HAS_TOKEN") !== "true") {
    throw new Error("There are updates to vet and the caller passes no CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY secret.");
  }

  const out = env("DEPENDENCY_DR_OUT");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "plan.json"), JSON.stringify({ ecosystem, directory, repo, baseSha: env("GITHUB_SHA"), updates }, null, 2) + "\n");
  setOutput("review", JSON.stringify(review.map((u) => u.id)));
  setOutput("publish", String(review.length + refresh.length > 0));
  // Names this run's artifacts. The resolve job ran a package manager, so
  // it could have uploaded artifacts under any name it knew of. It can't
  // have known this one.
  setOutput("key", randomBytes(16).toString("hex"));

  const rows = updates.map((u) => `| \`${u.name}\` | ${u.from && u.to ? `${u.from} → ${u.to}` : ""} | ${u.action === "review" ? "to be vetted" : u.action === "refresh" ? `refresh: ${u.reason}` : `skipped: ${u.reason}`} |`);
  for (const u of updates) console.log(`${u.name}: ${u.action}${u.reason ? ` (${u.reason})` : ""}`);
  summary([`### dependency-dr: ${ecosystem} in \`${directory}\``, "", updates.length ? ["| Dependency | Update | |", "|---|---|---|", ...rows].join("\n") : "Nothing to update.", ""].join("\n"));
  // What resolve left alone. It's that job's text, so it goes in a code
  // block and is kept short.
  const notes = (Array.isArray(resolved.notes) ? resolved.notes : []).slice(0, 100).map((n) => String(n).replace(/[`\r\n]/g, " ").slice(0, 300));
  if (notes.length) summary(["<details><summary>Left alone by resolve</summary>", "", "```", ...notes, "```", "", "</details>", ""].join("\n"));
});
