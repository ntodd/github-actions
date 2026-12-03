// The post job: posts the review job's findings as one review, or a note
// that it failed.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env, main, number } from "../lib/action.mjs";
import { client } from "../lib/github.mjs";
import { runPost } from "../lib/post.mjs";

const readIf = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

main(async () => {
  const repo = env("GITHUB_REPOSITORY");
  const { pr, since } = JSON.parse(readFileSync(join(env("PR_REVIEW_CONTEXT"), "context.json"), "utf8"));
  const dir = env("PR_REVIEW_RESULT");
  const result = readIf(join(dir, "result.json"));
  const gh = client({ token: env("GITHUB_TOKEN"), repo, apiUrl: env("GITHUB_API_URL", "https://api.github.com") });

  const out = await runPost({
    gh,
    number: pr.number,
    headSha: pr.headSha,
    since,
    result: result ? JSON.parse(result) : null,
    error: readIf(join(dir, "error.txt")).trim(),
    diff: readIf(join(dir, "input", "pr.diff")),
    maxNits: number("PR_REVIEW_MAX_NITS", 5),
    maxFindings: number("PR_REVIEW_MAX_FINDINGS", 15),
    runUrl: env("PR_REVIEW_RUN_URL"),
  });
  if (!out.posted) throw new Error("the review failed; the pull request has a note saying so");
  console.log(`Posted the review on #${pr.number} with ${out.comments} inline comments.`);
});
