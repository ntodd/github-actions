// The start job: decides whether this labeled event gets a review or a
// fix run, takes the label off, and writes context.json for the review
// and post jobs, or requests.json for the fix and apply jobs.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, list, main, number, setOutput } from "../lib/action.mjs";
import { runFixStart } from "../lib/fix-start.mjs";
import { client } from "../lib/github.mjs";
import { runStart } from "../lib/start.mjs";

main(async () => {
  const repo = env("GITHUB_REPOSITORY");
  const event = JSON.parse(readFileSync(env("GITHUB_EVENT_PATH"), "utf8"));
  const apiUrl = env("GITHUB_API_URL", "https://api.github.com");
  const gh = client({ token: env("GITHUB_TOKEN"), repo, apiUrl, graphqlUrl: env("GITHUB_GRAPHQL_URL", `${apiUrl}/graphql`) });

  const label = env("PR_REVIEW_LABEL", "request-review");
  const fixLabel = env("PR_REVIEW_FIX_LABEL", "apply-fixes");
  const trustedUsers = list(env("PR_REVIEW_TRUSTED_USERS"));
  const hasToken = env("PR_REVIEW_HAS_TOKEN") === "true";
  const dir = env("PR_REVIEW_OUT");

  // The fix label asks for the actions people picked on the findings.
  if (fixLabel !== label && event.label?.name === fixLabel) {
    setOutput("run", "false");
    const fix = await runFixStart({ gh, repo, event, label: fixLabel, trustedUsers, hasToken, hasApp: env("PR_REVIEW_HAS_APP") === "true" });
    setOutput("fix", String(fix.run));
    if (!fix.run) {
      console.log(`No fix run: ${fix.reason}.`);
      if (fix.error) throw new Error(fix.error);
      return;
    }
    const { pr, requests } = fix.context;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "requests.json"), JSON.stringify(fix.context, null, 2) + "\n");
    setOutput("head-sha", pr.headSha);
    // File it needs no Claude run.
    setOutput("claude", String(requests.some((r) => r.action !== "file")));
    console.log(`Carrying out ${requests.length} request${requests.length === 1 ? "" : "s"} on #${pr.number} at ${pr.headSha}: ${requests.map((r) => r.key).join(", ")}.`);
    return;
  }

  setOutput("fix", "false");
  const out = await runStart({ gh, repo, event, label, trustedUsers, maxLines: number("PR_REVIEW_MAX_LINES", 2000), hasToken });

  setOutput("run", String(out.run));
  if (!out.run) {
    console.log(`No review: ${out.reason}.`);
    if (out.error) throw new Error(out.error);
    return;
  }

  const { pr, since, previous, designThreads } = out.context;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "context.json"), JSON.stringify(out.context, null, 2) + "\n");
  setOutput("head-sha", pr.headSha);
  console.log(`Reviewing #${pr.number} at ${pr.headSha}, ${since ? `changes since ${since}` : "the whole pull request"}, with ${previous.length} earlier findings and ${designThreads.length} open design threads.`);
});
