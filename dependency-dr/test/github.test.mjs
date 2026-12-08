import { test } from "node:test";
import assert from "node:assert/strict";
import { client } from "../lib/github.mjs";

// Answers each request from a list, in order, and records what was sent.
function fakeFetch(...answers) {
  const sent = [];
  const fetch = async (url, init) => {
    sent.push({ url, method: init.method, auth: init.headers.authorization, body: init.body ? JSON.parse(init.body) : undefined });
    const { status = 200, body = null } = answers.shift() ?? {};
    const text = body === null ? "" : JSON.stringify(body);
    return { ok: status < 400, status, text: async () => text };
  };
  return { fetch, sent };
}
const gh = (fetch, over = {}) => client({ token: "tok", repo: "ntodd/app", apiUrl: "https://api.example", fetch, ...over });

test("reviewers are requested as logins and team slugs", async () => {
  const { fetch, sent } = fakeFetch({ status: 201, body: {} });
  await gh(fetch).requestReviewers(41, { users: ["alice"], teams: ["senior-devs"] });
  assert.deepEqual(sent, [{ url: "https://api.example/repos/ntodd/app/pulls/41/requested_reviewers", method: "POST", auth: "Bearer tok", body: { reviewers: ["alice"], team_reviewers: ["senior-devs"] } }]);
});

test("a pull request's reviews are listed and one is dismissed with a message", async () => {
  const { fetch, sent } = fakeFetch({ body: [{ id: 900, state: "APPROVED" }] }, { body: {} });
  const api = gh(fetch);
  assert.deepEqual(await api.reviews(7), [{ id: 900, state: "APPROVED" }]);
  await api.dismissReview(7, 900, "A different version now.");
  assert.equal(sent[0].url, "https://api.example/repos/ntodd/app/pulls/7/reviews?per_page=100&page=1");
  assert.deepEqual(sent[1], { url: "https://api.example/repos/ntodd/app/pulls/7/reviews/900/dismissals", method: "PUT", auth: "Bearer tok", body: { message: "A different version now.", event: "DISMISS" } });
});

test("auto-merge is turned on through GraphQL with the pull request's node id", async () => {
  const { fetch, sent } = fakeFetch({ body: { data: { enablePullRequestAutoMerge: { clientMutationId: null } } } });
  await gh(fetch).enableAutoMerge("PR_41", "squash");
  assert.equal(sent[0].url, "https://api.example/graphql");
  assert.equal(sent[0].method, "POST");
  assert.match(sent[0].body.query, /enablePullRequestAutoMerge\(input: \{ ?pullRequestId: \$id, mergeMethod: \$method ?\}\)/);
  assert.deepEqual(sent[0].body.variables, { id: "PR_41", method: "SQUASH" });
});

test("GraphQL has its own URL on a GitHub server", async () => {
  const { fetch, sent } = fakeFetch({ body: { data: {} } });
  await gh(fetch, { apiUrl: "https://ghe.example/api/v3", graphqlUrl: "https://ghe.example/api/graphql" }).enableAutoMerge("PR_1", "merge");
  assert.equal(sent[0].url, "https://ghe.example/api/graphql");
});

// GraphQL answers 200 with the reason in `errors`.
test("a refused auto-merge is an error with GitHub's reason", async () => {
  const refused = fakeFetch({ body: { data: { enablePullRequestAutoMerge: null }, errors: [{ type: "UNPROCESSABLE", message: "Pull request Auto merge is not allowed for this repository" }] } });
  await assert.rejects(gh(refused.fetch).enableAutoMerge("PR_41", "squash"), /Auto merge is not allowed for this repository/);
  const unauthorized = fakeFetch({ status: 401, body: { message: "Bad credentials" } });
  await assert.rejects(gh(unauthorized.fetch).enableAutoMerge("PR_41", "squash"), /401.*Bad credentials/);
});
