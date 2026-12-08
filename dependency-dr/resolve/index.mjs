// The resolve job: finds the outdated direct dependencies and writes each
// update's new lockfile and manifest to resolve.json. It runs mix or npm
// against registries, so it has no Claude credential and nothing it
// writes is trusted: the triage job checks all of it against the
// checkout.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env, main, number, setOutput, summary } from "../lib/action.mjs";
import { hexClient, http, npmClient } from "../lib/registry.mjs";
import { parseIgnore, run } from "../lib/resolve.mjs";
import { resolveMix } from "../lib/resolve-mix.mjs";
import { resolveNpm } from "../lib/resolve-npm.mjs";

main(async () => {
  const ecosystem = env("DEPENDENCY_DR_ECOSYSTEM");
  const dir = resolve(env("GITHUB_WORKSPACE", process.cwd()), env("DEPENDENCY_DR_DIRECTORY", "."));
  const days = number("DEPENDENCY_DR_MIN_AGE_DAYS", 3);
  const cutoff = days > 0 ? new Date(Date.now() - days * 86_400_000) : null;
  const ignore = parseIgnore(env("DEPENDENCY_DR_IGNORE"));
  const client = http();

  let out;
  if (ecosystem === "mix") out = await resolveMix({ dir, run, hex: hexClient({ http: client }), cutoff, ignore });
  else if (ecosystem === "npm") out = await resolveNpm({ dir, run, npm: npmClient({ http: client }), cutoff, ignore });
  else throw new Error(`ecosystem must be mix or npm, not ${JSON.stringify(ecosystem)}`);

  const dest = env("DEPENDENCY_DR_OUT");
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "resolve.json"), JSON.stringify({ ecosystem, ...out }, null, 2) + "\n");
  setOutput("count", out.updates.length);

  for (const u of out.updates) console.log(`${u.name}: ${u.from} → ${u.to}`);
  for (const note of out.notes) console.log(`Skipped ${note}`);
  summary(`Found ${out.updates.length} update${out.updates.length === 1 ? "" : "s"}${out.updates.length ? `: ${out.updates.map((u) => `\`${u.name}\` ${u.from} → ${u.to}`).join(", ")}` : ""}.`);
});
