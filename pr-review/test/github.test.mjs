import { test } from "node:test";
import assert from "node:assert/strict";
import { client } from "../lib/github.mjs";

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
    const route = routes.find((r) => r.method === method && r.match.test(url));
    if (!route) return new Response(JSON.stringify({ message: "no route" }), { status: 500 });
    const { status = 200, body = {} } = typeof route.reply === "function" ? route.reply(url) : route.reply;
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  };
  return { fetch, calls };
}

const make = (routes) => {
  const f = fakeFetch(routes);
  return { gh: client({ token: "t0k", repo: "ntodd/crew", apiUrl: "https://api.test", graphqlUrl: "https://graphql.test", fetch: f.fetch }), calls: f.calls };
};

test("removeLabel says whether it took the label off", async () => {
  const gone = make([{ method: "DELETE", match: /\/issues\/7\/labels\/request-review$/, reply: { status: 404, body: { message: "Label does not exist" } } }]);
  assert.equal(await gone.gh.removeLabel(7, "request-review"), false);
  assert.equal(gone.calls[0].headers.authorization, "Bearer t0k");

  const there = make([{ method: "DELETE", match: /\/issues\/7\/labels\/needs%20review$/, reply: { body: [] } }]);
  assert.equal(await there.gh.removeLabel(7, "needs review"), true);
  assert.equal(there.calls.length, 1);
});

test("listReviews and listReviewComments page through everything", async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i }));
  const pages = (url) => ({ body: new URL(url).searchParams.get("page") === "1" ? page1 : [{ id: 100 }] });
  const { gh, calls } = make([
    { method: "GET", match: /\/pulls\/7\/reviews\?/, reply: pages },
    { method: "GET", match: /\/pulls\/7\/comments\?/, reply: pages },
  ]);
  assert.equal((await gh.listReviews(7)).length, 101);
  assert.equal((await gh.listReviewComments(7)).length, 101);
  assert.equal(calls.length, 4);
  assert.equal(new URL(calls[0].url).searchParams.get("per_page"), "100");
});

test("compare gives the status, or null when GitHub can't compare", async () => {
  const { gh, calls } = make([
    { method: "GET", match: /\/compare\/aaa\.\.\.bbb$/, reply: { body: { status: "ahead", ahead_by: 2 } } },
    { method: "GET", match: /\/compare\/gone\.\.\.bbb$/, reply: { status: 404, body: { message: "No common ancestor" } } },
  ]);
  assert.equal(await gh.compare("aaa", "bbb"), "ahead");
  assert.equal(await gh.compare("gone", "bbb"), null);
  assert.equal(calls.length, 2);
});

test("createReview posts a COMMENT review on the given commit", async () => {
  const { gh, calls } = make([{ method: "POST", match: /\/pulls\/7\/reviews$/, reply: { body: { id: 1 } } }]);
  await gh.createReview(7, { commitId: "abc", body: "hi", comments: [{ path: "a", line: 1, side: "RIGHT", body: "x" }] });
  assert.deepEqual(calls[0].body, { commit_id: "abc", event: "COMMENT", body: "hi", comments: [{ path: "a", line: 1, side: "RIGHT", body: "x" }] });
});

test("a failed call carries its status", async () => {
  const { gh } = make([{ method: "POST", match: /\/pulls\/7\/reviews$/, reply: { status: 422, body: { message: "Line could not be resolved" } } }]);
  await assert.rejects(gh.createReview(7, { commitId: "abc", body: "hi", comments: [] }), (e) => e.status === 422 && /Line could not be resolved/.test(e.message));
});

test("getPull and comment hit the right endpoints", async () => {
  const { gh, calls } = make([
    { method: "GET", match: /\/pulls\/7$/, reply: { body: { number: 7 } } },
    { method: "POST", match: /\/issues\/7\/comments$/, reply: { status: 201, body: { id: 1 } } },
  ]);
  assert.equal((await gh.getPull(7)).number, 7);
  await gh.comment(7, "hello");
  assert.deepEqual(calls[1].body, { body: "hello" });
});

test("a design comment goes on a line, or on the file when it has no line", async () => {
  const { gh, calls } = make([{ method: "POST", match: /\/pulls\/7\/comments$/, reply: { status: 201, body: { id: 9 } } }]);
  await gh.createComment(7, { commitId: "abc", path: "lib/a.ex", line: 12, startLine: 10, body: "b" });
  await gh.createComment(7, { commitId: "abc", path: "lib/a.ex", line: 12, body: "b" });
  await gh.createComment(7, { commitId: "abc", path: "lib/a.ex", line: null, body: "b" });
  assert.deepEqual(calls.map((c) => c.body), [
    { commit_id: "abc", path: "lib/a.ex", body: "b", line: 12, side: "RIGHT", start_line: 10, start_side: "RIGHT" },
    { commit_id: "abc", path: "lib/a.ex", body: "b", line: 12, side: "RIGHT" },
    { commit_id: "abc", path: "lib/a.ex", body: "b", subject_type: "file" },
  ]);
});

test("a reply goes to the thread's first comment", async () => {
  const { gh, calls } = make([{ method: "POST", match: /\/pulls\/7\/comments\/11\/replies$/, reply: { status: 201, body: { id: 12 } } }]);
  await gh.reply(7, 11, "Addressed.");
  assert.deepEqual(calls[0].body, { body: "Addressed." });
});

test("resolvedThreads pages through the pull request's threads and gives the first comment of each resolved one", async () => {
  const page = (nodes, next) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null }, nodes } } } } });
  const thread = (id, isResolved) => ({ isResolved, comments: { nodes: [{ databaseId: id }] } });
  let n = 0;
  const { gh, calls } = make([{ method: "POST", match: /^https:\/\/graphql\.test$/, reply: () => ({ body: n++ ? page([thread(3, true)]) : page([thread(1, true), thread(2, false)], "c1") }) }]);
  assert.deepEqual([...(await gh.resolvedThreads(7))], [1, 3]);
  assert.deepEqual(calls.map((c) => c.body.variables), [
    { owner: "ntodd", name: "crew", number: 7, after: null },
    { owner: "ntodd", name: "crew", number: 7, after: "c1" },
  ]);
  assert.match(calls[0].body.query, /reviewThreads\(first: 100, after: \$after\)/);
});

test("a GraphQL answer with errors throws", async () => {
  const { gh } = make([{ method: "POST", match: /graphql/, reply: { body: { errors: [{ message: "Resource not accessible" }] } } }]);
  await assert.rejects(gh.resolvedThreads(7), /Resource not accessible/);
});
