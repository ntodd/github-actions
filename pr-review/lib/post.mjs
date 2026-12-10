// Posts the review, or a note that it failed, so a run that dies after
// taking the label off doesn't go unnoticed. Then the design findings
// that couldn't ride in the review, each as a thread of its own, and the
// replies in the earlier design threads.

import { commentableLines } from "./diff.mjs";
import { buildReview, bodyOnly } from "./review.mjs";

export async function runPost({ gh, number, headSha, since, result, design = null, threads = [], actions = false, error, diff, maxNits, maxFindings, runUrl, log = console.log }) {
  if (!result) {
    await gh.comment(number, `Couldn't finish the review of \`${headSha.slice(0, 7)}\`: ${error || "the review job failed"}. [The run](${runUrl}) has the details. Add the label again to retry.`);
    return { posted: false };
  }

  const review = buildReview({ result, design, threads, actions, lines: commentableLines(diff), headSha, since, maxNits, maxFindings });
  let separate = review.separate;
  try {
    await gh.createReview(number, { commitId: headSha, body: review.body, comments: review.comments });
  } catch (e) {
    // GitHub refuses the whole review over one comment it can't place.
    if (e.status !== 422 || review.comments.length === 0) throw e;
    log(`GitHub refused the inline comments (${e.message}). Posting them in the review's body.`);
    const flat = bodyOnly(review);
    await gh.createReview(number, { commitId: headSha, body: flat.body, comments: flat.comments });
    separate = flat.separate;
  }

  // The review is up and marks the commit as reviewed. From here a
  // failure costs one thread, so it's a warning and not a failed job.
  let failed = 0;
  for (const c of separate) {
    const send = (line) => gh.createComment(number, { commitId: headSha, path: c.path, line, startLine: line === null ? null : c.startLine, body: c.body });
    try {
      await send(c.line).catch((e) => {
        // A line GitHub won't take: the file will do.
        if (e.status !== 422 || c.line === null) throw e;
        return send(null);
      });
    } catch (e) {
      failed++;
      log(`::warning::Couldn't post the design finding "${c.title}" on ${c.path}: ${e.message}`);
    }
  }
  let replies = 0;
  for (const r of review.replies) {
    try {
      await gh.reply(number, r.commentId, r.body);
      replies++;
    } catch (e) {
      log(`::warning::Couldn't reply in the design thread at comment ${r.commentId}: ${e.message}`);
    }
  }
  return { posted: true, comments: review.comments.length, design: { posted: review.designCount - failed, failed, replies } };
}
