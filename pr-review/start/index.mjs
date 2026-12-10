// The start job: decides whether this labeled event gets a review, takes
// the label off, and writes context.json for the review and post jobs.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env, list, main, number, setOutput } from "../lib/action.mjs";
import { client } from "../lib/github.mjs";
import { runStart } from "../lib/start.mjs";

main(async () => {
  const repo = env("GITHUB_REPOSITORY");
  const event = JSON.parse(readFileSync(env("GITHUB_EVENT_PATH"), "utf8"));
  const apiUrl = env("GITHUB_API_URL", "https://api.github.com");
  const gh = client({ token: env("GITHUB_TOKEN"), repo, apiUrl, graphqlUrl: env("GITHUB_GRAPHQL_URL", `${apiUrl}/graphql`) });

  const out = await runStart({
    gh,
    repo,
    event,
    label: env("PR_REVIEW_LABEL", "request-review"),
    trustedUsers: list(env("PR_REVIEW_TRUSTED_USERS")),
    maxLines: number("PR_REVIEW_MAX_LINES", 2000),
    hasToken: env("PR_REVIEW_HAS_TOKEN") === "true",
  });

  setOutput("run", String(out.run));
  if (!out.run) {
    console.log(`No review: ${out.reason}.`);
    if (out.error) throw new Error(out.error);
    return;
  }

  const { pr, since, previous, designThreads } = out.context;
  const dir = env("PR_REVIEW_OUT");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "context.json"), JSON.stringify(out.context, null, 2) + "\n");
  setOutput("head-sha", pr.headSha);
  console.log(`Reviewing #${pr.number} at ${pr.headSha}, ${since ? `changes since ${since}` : "the whole pull request"}, with ${previous.length} earlier findings and ${designThreads.length} open design threads.`);
});
