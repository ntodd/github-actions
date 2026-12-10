// The GitHub REST calls pr-review makes, over fetch, so it needs no npm
// install.

export function client({ token, repo, apiUrl = "https://api.github.com", graphqlUrl = `${apiUrl}/graphql`, fetch = globalThis.fetch }) {
  async function send(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "pr-review",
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

  // GraphQL answers 200 with the reason in `errors`.
  async function graphql(query, variables) {
    const { res, data } = await send("POST", graphqlUrl, { query, variables });
    if (!res.ok || data?.errors?.length) throw new Error(`GitHub GraphQL ${res.status}: ${data?.errors?.map((e) => e.message).join("; ") || data?.message || "no message"}`);
    return data.data;
  }

  async function all(path) {
    const out = [];
    for (let page = 1; ; page++) {
      const batch = await request("GET", `${path}?${new URLSearchParams({ per_page: "100", page: String(page) })}`);
      out.push(...batch);
      if (batch.length < 100) return out;
    }
  }

  return {
    getPull(number) {
      return request("GET", `/repos/${repo}/pulls/${number}`);
    },

    // False when it was already gone.
    async removeLabel(number, name) {
      try {
        await request("DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`);
        return true;
      } catch (e) {
        if (e.status === 404) return false;
        throw e;
      }
    },

    comment(number, body) {
      return request("POST", `/repos/${repo}/issues/${number}/comments`, { body });
    },

    listReviews(number) {
      return all(`/repos/${repo}/pulls/${number}/reviews`);
    },

    listReviewComments(number) {
      return all(`/repos/${repo}/pulls/${number}/comments`);
    },

    // "ahead" when head contains base, or null when they share no history.
    async compare(base, head) {
      try {
        return (await request("GET", `/repos/${repo}/compare/${base}...${head}`)).status;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    createReview(number, { commitId, body, comments }) {
      return request("POST", `/repos/${repo}/pulls/${number}/reviews`, { commit_id: commitId, event: "COMMENT", body, comments });
    },

    // One comment in a thread of its own: on a line, or on the file when
    // it has no line. A review's own comments can't be on a file.
    createComment(number, { commitId, path, line, startLine, body }) {
      const where = line == null ? { subject_type: "file" } : { line, side: "RIGHT", ...(startLine != null ? { start_line: startLine, start_side: "RIGHT" } : {}) };
      return request("POST", `/repos/${repo}/pulls/${number}/comments`, { commit_id: commitId, path, body, ...where });
    },

    reply(number, commentId, body) {
      return request("POST", `/repos/${repo}/pulls/${number}/comments/${commentId}/replies`, { body });
    },

    // Every review thread with its comments. GraphQL, because only it has
    // a thread's id and whether it's resolved, and who last edited a
    // comment, which is who ticked its checkbox (a person: a bot's edit
    // gives no editor). A bot's login comes without the "[bot]" REST adds.
    async reviewThreads(number) {
      const [owner, name] = repo.split("/");
      const query = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes {
      id isResolved path line
      comments(first: 100) { nodes { databaseId url body author { __typename login } editor { __typename login } } }
    } }
  } }
}`;
      const out = [];
      for (let after = null; ; ) {
        const threads = (await graphql(query, { owner, name, number, after })).repository.pullRequest.reviewThreads;
        for (const t of threads.nodes) {
          out.push({
            id: t.id,
            resolved: t.isResolved,
            path: t.path,
            line: t.line ?? null,
            comments: t.comments.nodes.map((c) => ({ id: c.databaseId, url: c.url, author: c.author?.login ?? "ghost", bot: c.author?.__typename === "Bot", body: c.body, editor: c.editor && c.editor.__typename !== "Bot" ? c.editor.login : null })),
          });
        }
        if (!threads.pageInfo.hasNextPage) return out;
        after = threads.pageInfo.endCursor;
      }
    },

    resolveThread(id) {
      return graphql("mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }", { id });
    },

    getComment(id) {
      return request("GET", `/repos/${repo}/pulls/comments/${id}`);
    },

    updateComment(id, body) {
      return request("PATCH", `/repos/${repo}/pulls/comments/${id}`, { body });
    },

    createIssue({ title, body }) {
      return request("POST", `/repos/${repo}/issues`, { title, body });
    },

    addLabels(number, labels) {
      return request("POST", `/repos/${repo}/issues/${number}/labels`, { labels });
    },

    createPull({ title, head, base, body }) {
      return request("POST", `/repos/${repo}/pulls`, { title, head, base, body });
    },

    // One commit on top of `parent` with the given changes, made through
    // the API so it's the token's own and GitHub signs it. Each change is
    // { path, status: "A" | "M" | "D", mode, content: Buffer }.
    async commit({ parent, message, changes }) {
      const base = await request("GET", `/repos/${repo}/git/commits/${parent}`);
      const tree = [];
      for (const c of changes) {
        if (c.status === "D") {
          tree.push({ path: c.path, mode: "100644", type: "blob", sha: null });
          continue;
        }
        const blob = await request("POST", `/repos/${repo}/git/blobs`, { content: c.content.toString("base64"), encoding: "base64" });
        tree.push({ path: c.path, mode: c.mode, type: "blob", sha: blob.sha });
      }
      const made = await request("POST", `/repos/${repo}/git/trees`, { base_tree: base.tree.sha, tree });
      return (await request("POST", `/repos/${repo}/git/commits`, { message, tree: made.sha, parents: [parent] })).sha;
    },

    // Never forced: GitHub refuses when the branch isn't where the
    // commit's parent says it is.
    updateRef(branch, sha) {
      return request("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha, force: false });
    },

    createRef(branch, sha) {
      return request("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha });
    },

    // The first comment's id of every resolved thread. REST doesn't say
    // which threads are resolved.
    async resolvedThreads(number) {
      const [owner, name] = repo.split("/");
      const query = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { isResolved comments(first: 1) { nodes { databaseId } } } }
  } }
}`;
      const out = new Set();
      for (let after = null; ; ) {
        const threads = (await graphql(query, { owner, name, number, after })).repository.pullRequest.reviewThreads;
        for (const t of threads.nodes) if (t.isResolved && t.comments.nodes[0]) out.add(t.comments.nodes[0].databaseId);
        if (!threads.pageInfo.hasNextPage) return out;
        after = threads.pageInfo.endCursor;
      }
    },
  };
}
