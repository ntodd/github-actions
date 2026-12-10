// Decides whether a labeled event gets a review, and gathers what the
// review needs. The label comes off first, so adding it again is how to
// ask for another review, and a failed run can't loop.

import { designId, designStatus, designedSha } from "./design.mjs";
import { markedSha, unmarked, COMMENT_MARKER } from "./review.mjs";

export const BOT = "github-actions[bot]";
const MAX_PREVIOUS = 50;

const skip = (reason) => ({ run: false, reason });
const short = (sha) => sha.slice(0, 7);
const count = (n) => n.toLocaleString("en-US");

// The bot's earlier inline findings, with the replies they got, so Claude
// doesn't repeat them and can see what was answered.
function previousFindings(comments) {
  const ours = comments.filter((c) => c.user?.login === BOT && !c.in_reply_to_id && c.body?.includes(COMMENT_MARKER));
  return ours.slice(-MAX_PREVIOUS).map((c) => ({
    path: c.path,
    line: c.line ?? c.original_line,
    outdated: c.line == null,
    body: c.body.replace(COMMENT_MARKER, "").trim(),
    replies: comments.filter((r) => r.in_reply_to_id === c.id).map((r) => ({ author: r.user?.login ?? "ghost", body: r.body })),
  }));
}

// The bot's design findings whose threads are still open: not resolved,
// and not ones the bot already called fixed or accepted. Each has its own
// thread, so a later review can ask where it stands.
async function designThreads(gh, number, comments, log) {
  const ours = comments.filter((c) => c.user?.login === BOT && !c.in_reply_to_id && designId(c.body));
  if (!ours.length) return [];
  let resolved = new Set();
  try {
    resolved = await gh.resolvedThreads(number);
  } catch (e) {
    log(`::warning::Couldn't read which review threads are resolved, so every open design thread is checked: ${e.message}`);
  }
  const threads = [];
  for (const c of ours) {
    const replies = comments.filter((r) => r.in_reply_to_id === c.id);
    const settled = replies.some((r) => r.user?.login === BOT && ["fixed", "accepted"].includes(designStatus(r.body)?.status));
    if (resolved.has(c.id) || settled) continue;
    const onFile = c.subject_type === "file";
    threads.push({
      id: designId(c.body),
      commentId: c.id,
      path: c.path,
      line: onFile ? null : (c.line ?? c.original_line ?? null),
      outdated: !onFile && c.line == null,
      body: unmarked(c.body),
      replies: replies.map((r) => ({ author: r.user?.login ?? "ghost", ours: r.user?.login === BOT, body: unmarked(r.body) })),
    });
  }
  return threads.slice(-MAX_PREVIOUS);
}

// The marker has to name the commit GitHub has the review on.
const ourReviews = (reviews) => reviews.filter((r) => r.user?.login === BOT && markedSha(r.body) && markedSha(r.body) === r.commit_id);

function lastReviewed(reviews) {
  const ours = ourReviews(reviews);
  ours.sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)));
  return ours.length ? markedSha(ours.at(-1).body) : null;
}

export async function runStart({ gh, repo, event, label, trustedUsers, maxLines, hasToken, log = console.log }) {
  if (event.action !== "labeled" || event.label?.name !== label) return skip(`not the ${label} label`);
  const number = event.pull_request?.number;
  // A fork's run has a read-only token and no secrets.
  if (event.pull_request?.head?.repo?.full_name !== repo) return skip("a fork's pull request");
  if (trustedUsers.length && !trustedUsers.includes(event.sender?.login)) return skip(`${event.sender?.login} isn't a trusted user`);

  // Gone already: someone took it off before this queued run started, or
  // this is a rerun of a request that was already handled.
  if (!(await gh.removeLabel(number, label))) return skip("the label was already gone");

  if (!hasToken) {
    const error = "Can't review: the caller passes no `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` secret.";
    await gh.comment(number, error);
    return { run: false, reason: "no Claude token", error };
  }

  // The event may be stale by the time a queued run starts.
  const pr = await gh.getPull(number);
  if (pr.state !== "open") return skip("the pull request isn't open");

  const changed = (pr.additions ?? 0) + (pr.deletions ?? 0);
  if (maxLines > 0 && changed > maxLines) {
    await gh.comment(
      number,
      `Skipped the review: this pull request changes ${count(changed)} lines, over the ${count(maxLines)}-line limit (\`max-changed-lines\`). Split it up, or raise the limit in the caller.`,
    );
    return skip("too big");
  }

  const head = pr.head.sha;
  const reviews = await gh.listReviews(number);
  const last = lastReviewed(reviews);
  if (last === head) {
    await gh.comment(number, `Nothing new to review since \`${short(head)}\`.`);
    return skip("nothing new");
  }
  // Review from the last reviewed commit only while the branch still has it.
  const since = last && (await gh.compare(last, head)) === "ahead" ? last : "";
  const comments = await gh.listReviewComments(number);

  return {
    run: true,
    context: {
      pr: {
        number,
        title: pr.title ?? "",
        body: pr.body ?? "",
        author: pr.user?.login ?? "ghost",
        draft: Boolean(pr.draft),
        baseRef: pr.base.ref,
        baseSha: pr.base.sha,
        defaultBranch: pr.base.repo?.default_branch ?? "",
        headSha: head,
      },
      since,
      previous: previousFindings(comments),
      // Whether a design pass has finished on this pull request before.
      designed: ourReviews(reviews).some((r) => designedSha(r.body) === r.commit_id),
      designThreads: await designThreads(gh, number, comments, log),
    },
  };
}
