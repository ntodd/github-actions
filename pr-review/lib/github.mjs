// The GitHub REST calls pr-review makes, over fetch, so it needs no npm
// install.

export function client({ token, repo, apiUrl = "https://api.github.com", fetch = globalThis.fetch }) {
  async function request(method, path, body) {
    const res = await fetch(`${apiUrl}${path}`, {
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
    if (!res.ok) {
      const err = new Error(`GitHub ${res.status} on ${method} ${path.split("?")[0]}: ${data?.message ?? "no message"}`);
      err.status = res.status;
      throw err;
    }
    return data;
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
  };
}
