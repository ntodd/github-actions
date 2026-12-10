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
