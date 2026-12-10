// The apply job: carries out what the fix job prepared. It has the
// workflow's token for the replies and the App's for everything that
// has to start CI or needs more than a reply: the commit, the draft
// branches and pull requests, the issues, and resolving the threads. It
// has no Claude credential, and takes nothing from the fix job on trust.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { installationToken } from "../../dependency-dr/lib/app-token.mjs";
import { env, main, summary } from "../lib/action.mjs";
import { runApply } from "../lib/apply.mjs";
import { client } from "../lib/github.mjs";
import { patchChanges } from "../lib/patch.mjs";

const readIf = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const PERMISSIONS = { metadata: "read", contents: "write", pull_requests: "write" };

main(async () => {
  const repo = env("GITHUB_REPOSITORY");
  const apiUrl = env("GITHUB_API_URL", "https://api.github.com");
  const graphqlUrl = env("GITHUB_GRAPHQL_URL", `${apiUrl}/graphql`);
  const context = JSON.parse(readFileSync(join(env("PR_REVIEW_CONTEXT"), "requests.json"), "utf8"));
  const dir = env("PR_REVIEW_RESULT");
  const fix = readIf(join(dir, "fix.json"));

  const [jobToken, appId, appKey] = [env("GITHUB_TOKEN"), env("PR_REVIEW_APP_ID"), process.env.PR_REVIEW_APP_KEY ?? ""];
  // git runs on the pull request's checkout below. It doesn't get these.
  delete process.env.GITHUB_TOKEN;
  delete process.env.PR_REVIEW_APP_KEY;
  if (!appId || !appKey.trim()) throw new Error("app-id or the APP_PRIVATE_KEY secret is empty");

  const mint = (permissions) => installationToken({ appId, privateKey: appKey, repo, apiUrl, permissions });
  let token;
  try {
    token = (await mint({ ...PERMISSIONS, issues: "write" })).token;
  } catch (e) {
    // GitHub refuses a whole token over one permission the App doesn't have.
    console.log(`::warning::The App's token couldn't include Issues: Read and write, which File it needs. Carrying on without it. ${e.message}`);
    token = (await mint(PERMISSIONS)).token;
  }

  const cwd = env("GITHUB_WORKSPACE", process.cwd());
  const out = await runApply({
    gh: client({ token: jobToken, repo, apiUrl, graphqlUrl }),
    app: client({ token, repo, apiUrl, graphqlUrl }),
    context,
    fix: fix ? JSON.parse(fix) : null,
    error: readIf(join(dir, "error.txt")).trim(),
    changesFor(name) {
      const patchFile = join(dir, `${name}.patch`);
      if (!existsSync(patchFile)) throw new Error("the fix job left no patch for it");
      return patchChanges({ cwd, patchFile });
    },
    reviewLabel: env("PR_REVIEW_LABEL", "request-review"),
    rereview: env("PR_REVIEW_REREVIEW") === "true",
  });

  const line = [
    out.commit ? `Pushed \`${out.commit.slice(0, 7)}\` with ${out.fixed} fix${out.fixed === 1 ? "" : "es"}.` : "No fix commit.",
    `${out.planned} planned, ${out.drafted} drafted, ${out.filed} filed, ${out.failed} that couldn't be done.`,
  ].join(" ");
  console.log(line);
  summary(line);
});
