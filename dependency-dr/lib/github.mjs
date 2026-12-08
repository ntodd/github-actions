// The GitHub calls dependency-dr makes, over fetch, so it needs no npm
// install. All REST but one.

const LABELS = {
  dependencies: { color: "0366d6", description: "Updates a dependency" },
  "dependency-dr": { color: "d93f0b", description: "A dependency update dependency-dr wouldn't pass" },
};

export function client({ token, repo, apiUrl = "https://api.github.com", graphqlUrl = `${apiUrl}/graphql`, fetch = globalThis.fetch }) {
  async function send(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "dependency-dr",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = res.status === 204 ? "" : await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    return { res, data };
  }

  async function request(method, path, body) {
    const { res, data } = await send(method, `${apiUrl}${path}`, body);
    if (!res.ok) {
      const err = new Error(`GitHub ${res.status} on ${method} ${path.split("?")[0]}: ${data?.message ?? "no message"}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // GraphQL answers 200 to a mutation it refuses, with the reason in `errors`.
  async function graphql(query, variables) {
    const { res, data } = await send("POST", graphqlUrl, { query, variables });
    if (res.ok && !data?.errors?.length) return data?.data;
    const err = new Error(`GitHub ${res.status} on GraphQL: ${data?.errors?.map((e) => e.message).join(" ") || data?.message || "no message"}`);
    err.status = res.status;
    throw err;
  }

  async function all(path, query = {}) {
    const out = [];
    for (let page = 1; ; page++) {
      const batch = await request("GET", `${path}?${new URLSearchParams({ ...query, per_page: "100", page: String(page) })}`);
      out.push(...batch);
      if (batch.length < 100) return out;
    }
  }

  const r = `/repos/${repo}`;
  return {
    openPulls: () => all(`${r}/pulls`, { state: "open" }),
    closedPulls: (branch) => all(`${r}/pulls`, { state: "closed", head: `${repo.split("/")[0]}:${branch}` }),
    getPull: (number) => request("GET", `${r}/pulls/${number}`),
    createPull: ({ title, head, base, body }) => request("POST", `${r}/pulls`, { title, head, base, body }),
    updatePull: (number, { title, body }) => request("PATCH", `${r}/pulls/${number}`, { title, body }),

    // Teams go by slug, and have to be in the repo's organization.
    requestReviewers: (number, { users, teams }) => request("POST", `${r}/pulls/${number}/requested_reviewers`, { reviewers: users, team_reviewers: teams }),
    reviews: (number) => all(`${r}/pulls/${number}/reviews`),
    dismissReview: (number, id, message) => request("PUT", `${r}/pulls/${number}/reviews/${id}/dismissals`, { message, event: "DISMISS" }),
    // REST has no call for this. `id` is the pull request's node_id.
    enableAutoMerge: (id, method) =>
      graphql("mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId } }", { id, method: method.toUpperCase() }),

    // Pull requests come back from this endpoint too. Callers drop them.
    issues: (label) => all(`${r}/issues`, { labels: label, state: "all" }),
    createIssue: ({ title, body, labels }) => request("POST", `${r}/issues`, { title, body, labels }),
    closeIssue: (number) => request("PATCH", `${r}/issues/${number}`, { state: "closed", state_reason: "completed" }),
    comment: (number, body) => request("POST", `${r}/issues/${number}/comments`, { body }),
    addLabels: (number, labels) => request("POST", `${r}/issues/${number}/labels`, { labels }),

    async ensureLabel(name) {
      try {
        await request("GET", `${r}/labels/${encodeURIComponent(name)}`);
        return;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      try {
        await request("POST", `${r}/labels`, { name, ...(LABELS[name] ?? { color: "ededed" }) });
      } catch (e) {
        // Another dependency-dr job in the same run made it first.
        if (e.status !== 422) throw e;
      }
    },

    async defaultBranch() {
      return (await request("GET", r)).default_branch;
    },

    // One commit on top of `parent` that replaces the given files, made
    // through the API so no git credential is ever on disk.
    async commit({ parent, message, files }) {
      const base = await request("GET", `${r}/git/commits/${parent}`);
      const tree = await request("POST", `${r}/git/trees`, {
        base_tree: base.tree.sha,
        tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })),
      });
      return (await request("POST", `${r}/git/commits`, { message, tree: tree.sha, parents: [parent] })).sha;
    },

    // Points the branch at the commit, creating it or moving it.
    async setBranch(branch, sha) {
      try {
        await request("PATCH", `${r}/git/refs/heads/${branch}`, { sha, force: true });
      } catch (e) {
        if (e.status !== 404 && e.status !== 422) throw e;
        await request("POST", `${r}/git/refs`, { ref: `refs/heads/${branch}`, sha });
      }
    },
  };
}
