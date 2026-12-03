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
  return { gh: client({ token: "t0k", repo: "ntodd/crew", apiUrl: "https://api.test", fetch: f.fetch }), calls: f.calls };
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
