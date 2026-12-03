// Posts the review, or a note that it failed, so a run that dies after
// taking the label off doesn't go unnoticed.

import { commentableLines } from "./diff.mjs";
import { buildReview, bodyOnly } from "./review.mjs";

export async function runPost({ gh, number, headSha, since, result, error, diff, maxNits, maxFindings, runUrl, log = console.log }) {
  if (!result) {
    await gh.comment(number, `Couldn't finish the review of \`${headSha.slice(0, 7)}\`: ${error || "the review job failed"}. [The run](${runUrl}) has the details. Add the label again to retry.`);
    return { posted: false };
  }

  const review = buildReview({ result, lines: commentableLines(diff), headSha, since, maxNits, maxFindings });
  try {
    await gh.createReview(number, { commitId: headSha, body: review.body, comments: review.comments });
  } catch (e) {
    // GitHub refuses the whole review over one comment it can't place.
    if (e.status !== 422 || review.comments.length === 0) throw e;
    log(`GitHub refused the inline comments (${e.message}). Posting them in the review's body.`);
    const flat = bodyOnly(review);
    await gh.createReview(number, { commitId: headSha, body: flat.body, comments: flat.comments });
  }
  return { posted: true, comments: review.comments.length };
}
