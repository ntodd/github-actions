// The review job's first step: downloads, checks and unpacks one update's
// packages, and writes prepared.json. It has no Claude credential. If a
// package can't be checked or unpacked, the update is flagged here and
// Claude never runs.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, main, setOutput, summary } from "../lib/action.mjs";
import { prepareReview } from "../lib/fetch.mjs";
import { http } from "../lib/registry.mjs";
import { fetchSummary } from "../lib/report.mjs";

main(async () => {
  const out = env("DEPENDENCY_DR_OUT");
  mkdirSync(out, { recursive: true });
  try {
    const plan = JSON.parse(readFileSync(join(env("DEPENDENCY_DR_PLAN"), "plan.json"), "utf8"));
    const update = plan.updates.find((u) => u.id === env("DEPENDENCY_DR_ID") && u.action === "review");
    if (!update) throw new Error(`the plan has no update to vet named ${env("DEPENDENCY_DR_ID")}`);
    const workDir = env("DEPENDENCY_DR_WORK");
    mkdirSync(workDir, { recursive: true });

    const web = http();
    const token = env("GITHUB_TOKEN");
    const api = env("GITHUB_API_URL", "https://api.github.com");
    // For a changelog, when the package ships none. Public repos only.
    const releases = async (repo) => (token ? ((await web.json(`${api}/repos/${repo}/releases?per_page=100`, { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" })) ?? []) : []);

    const prepared = await prepareReview({ update, workDir, http: web, releases });
    for (const p of prepared.packages) console.log(`${p.name} ${p.from ? `${p.from.version} → ` : ""}${p.to.version}: ${p.stats.changed} changed, ${p.stats.added} added, ${p.stats.removed} deleted`);
    for (const s of prepared.signals) console.log(`${s.level}: ${s.text}`);
    writeFileSync(join(out, "prepared.json"), JSON.stringify(prepared, null, 2) + "\n");
    summary(fetchSummary({ update, prepared }));
    if (!prepared.readable) {
      writeFileSync(join(out, "result.json"), JSON.stringify({ id: update.id, digest: update.digest, review: null, signals: prepared.signals, packages: prepared.packages }, null, 2) + "\n");
    }
    setOutput("review", String(prepared.readable));
  } catch (e) {
    writeFileSync(join(out, "error.txt"), e.message);
    throw e;
  }
});
