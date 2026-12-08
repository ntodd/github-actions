// The publish job: opens the pull requests and issues. It writes as the
// GitHub App when the caller gives one, so the pull requests start CI,
// and as the job's token otherwise.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env, main, setOutput, summary } from "../lib/action.mjs";
import { installationToken } from "../lib/app-token.mjs";
import { client } from "../lib/github.mjs";
import { parseReviewers, publishToken, runPublish } from "../lib/publish.mjs";

const readIf = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

main(async () => {
  const repo = env("GITHUB_REPOSITORY");
  const apiUrl = env("GITHUB_API_URL", "https://api.github.com");
  const plan = JSON.parse(readFileSync(join(env("DEPENDENCY_DR_PLAN"), "plan.json"), "utf8"));

  const results = new Map();
  for (const u of plan.updates.filter((x) => x.action === "review")) {
    const dir = join(env("DEPENDENCY_DR_RESULTS"), u.id);
    const result = readIf(join(dir, "result.json"));
    results.set(u.id, result ? { result: JSON.parse(result) } : { error: readIf(join(dir, "error.txt")).trim() });
  }

  const [appId, appKey] = [env("DEPENDENCY_DR_APP_ID"), process.env.DEPENDENCY_DR_APP_KEY ?? ""];
  if (appId && !appKey.trim()) throw new Error("app-id is set and the APP_PRIVATE_KEY secret is empty");
  const reviewers = parseReviewers(env("DEPENDENCY_DR_REVIEWERS"));
  const autoMerge = env("DEPENDENCY_DR_AUTO_MERGE");
  if (!["", "merge", "squash", "rebase"].includes(autoMerge)) throw new Error(`auto-merge must be merge, squash or rebase, or empty, not ${autoMerge}`);
  const token = appId ? await publishToken({ reviewers, mint: (permissions) => installationToken({ appId, privateKey: appKey, repo, apiUrl, permissions }) }) : env("GITHUB_TOKEN");
  const gh = client({ token, repo, apiUrl, graphqlUrl: env("GITHUB_GRAPHQL_URL", `${apiUrl}/graphql`) });

  const defaultBranch = await gh.defaultBranch();
  const mode = env("DEPENDENCY_DR_DRY_RUN", "auto");
  if (!["auto", "always", "never"].includes(mode)) throw new Error(`dry-run must be auto, always or never, not ${mode}`);
  const dryRun = mode === "always" || (mode === "auto" && env("GITHUB_REF") !== `refs/heads/${defaultBranch}`);

  const out = await runPublish({ gh, plan, results, dryRun, defaultBranch, prLabel: env("DEPENDENCY_DR_PR_LABEL", "dependencies"), flagLabel: env("DEPENDENCY_DR_FLAG_LABEL", "dependency-dr"), reviewers, autoMerge, runUrl: env("DEPENDENCY_DR_RUN_URL") });

  const ref = (x) => (x.number ? `#${x.number}` : `\`${x.id}\``);
  const lines = [
    out.opened.length && `Opened ${out.opened.map(ref).join(", ")}.`,
    out.updated.length && `Updated ${out.updated.map(ref).join(", ")}.`,
    out.refreshed.length && `Refreshed ${out.refreshed.map(ref).join(", ")}.`,
    out.flagged.length && `Flagged ${out.flagged.map(ref).join(", ")}.`,
    ...out.failed.map((f) => `\`${f.id}\` wasn't vetted: ${f.error}`),
  ].filter(Boolean);
  summary([`### dependency-dr${dryRun ? " (dry run)" : ""}`, "", ...(lines.length ? lines : ["Nothing to publish."]), "", out.report].join("\n"));
  setOutput("opened-count", out.opened.length + out.updated.length);
  setOutput("flagged-count", out.flagged.length);
  if (out.failed.length) throw new Error(`${out.failed.length} update${out.failed.length === 1 ? "" : "s"} couldn't be vetted or published`);
});
